/**
 * The aggregate's behaviour (POD-2020) — W2's acceptance criteria, as tests.
 *
 * A Claude session hitting a permission prompt or an AskUserQuestion produces a
 * durable row; answering drives the native menu through the EXISTING delivery
 * path; answering twice returns the typed error; a re-rendered classified menu
 * does not mint a second row.
 */

import {
  type AgentRuntimeState,
  type AgentState,
  agentStateFromRuntime,
  asIssueId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@podium/model'
import type { QuestionPrompt, QuestionSelection } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { workspaceQueries } from '../../store/executor/sync-drizzle'
import { type InteractionRow, InteractionsRepository } from '../../store/interactions'
import { deliveringThrough } from '../../test-support/interaction-delivery'
import { openMigratedTestDatabase } from '../../test-support/migrated-database'
import { openTestStore } from '../../test-support/open-test-store'
import { seedLiveSession } from '../../test-support/session-follow-ups'
import { stageASeam } from '../../test-support/stage-a-seam'
import type { AnswerDeliveryResult } from '../interactions/answer-delivery'
import type { InboxPrincipalReference } from '../sessions/inbox'
import { driverInteractionId } from './identity'
import { type InteractionDelivery, InteractionService, type StoredSession } from './service'
import { storedSessionDeps } from './stored-session'

/** A literal rather than the exported `SYSTEM_INBOX_PRINCIPAL`: importing that
 *  VALUE pulls `modules/sessions/inbox` — and `bun:sqlite` behind it — into the
 *  test graph. The service only ever passes this through to the delivery gate,
 *  so the shape is all the test needs. */
const PRINCIPAL: InboxPrincipalReference = {
  kind: 'system',
  attribution: { actor: { kind: 'system', job: 'interaction-test' }, onBehalfOf: null },
  principalRef: 'interaction-test',
  delegation: null,
}

const S = asSessionId('ses_1')

/** What today's detection reports, in the form the server saves. */
const state = (partial: Partial<AgentRuntimeState>): AgentState =>
  agentStateFromRuntime({
    phase: 'idle',
    since: '2026-08-14T00:00:00.000Z',
    nativeSubagentCount: 0,
    ...partial,
  })

const permissionState = (detail = 'ls'): AgentState =>
  state({
    phase: 'needs_user',
    stateSource: 'hook',
    need: { kind: 'permission', ask: { toolName: 'Bash', detail, canAlwaysAllow: false } },
  })

const questionState = (): AgentState =>
  state({ phase: 'needs_user', stateSource: 'classifier', need: { kind: 'question' } })

const ASK_USER_QUESTION = {
  role: 'tool',
  toolName: 'AskUserQuestion',
  toolInputJson: JSON.stringify({
    questions: [
      {
        question: 'Which database?',
        multiSelect: false,
        options: [{ label: 'Postgres' }, { label: 'SQLite' }],
      },
    ],
  }),
}

/** The side-by-side dialog: single-select with per-option previews. It has NO
 *  Other row, so free text cannot be typed into it (POD-770). */
const ASK_USER_QUESTION_PREVIEW = {
  role: 'tool',
  toolName: 'AskUserQuestion',
  toolInputJson: JSON.stringify({
    questions: [
      {
        question: 'Which migration?',
        multiSelect: false,
        options: [
          { label: 'Expand', preview: 'ALTER TABLE …' },
          { label: 'Rebuild', preview: 'CREATE TABLE __new …' },
        ],
      },
    ],
  }),
}

/**
 * THE SESSION ROWS THE SERVICE DECIDES ON (POD-8108), in memory: what `sessionWrite` and
 * `turnEpochOf` read. As in the server, a state is stored before its handler runs
 * (`agentStateReactions` runs after the state's commit): {@link attach} stores each state
 * `onStateChanged` is called with, then handles it. An exit ends the session and runs the exit
 * reaction's close (`interactions.close-for-ended-session`).
 */
function storedSessions(store: InteractionsRepository) {
  const rows = new Map<SessionId, StoredSession>()
  const turns = new Map<SessionId, number>()
  const at = '2026-08-14T00:59:59.000Z'
  return {
    deps: {
      sessionWrite: async <T>(
        sessionId: SessionId,
        write: (stored: StoredSession) => Promise<T>,
      ): Promise<T> => await write(rows.get(sessionId) ?? { ended: false, agentState: undefined }),
      turnEpochOf: async (sessionId: SessionId) => turns.get(sessionId),
    },
    /** Store `agentState` on the session's row, as a state report does, without its handler. */
    stored(sessionId: SessionId, agentState: AgentState): void {
      rows.set(sessionId, { ended: false, agentState })
    },
    /** The runtime event stream moved to `turn` (its checkpoint). */
    turn(sessionId: SessionId, turn: number): void {
      turns.set(sessionId, turn)
    },
    async exit(sessionId: SessionId): Promise<void> {
      rows.set(sessionId, { ended: true, agentState: rows.get(sessionId)?.agentState })
      await store.closeSession(sessionId, 'expired', at)
      await store.overtakeSession(sessionId, at)
    },
    /** Each state `svc.onStateChanged` gets is stored first, as the server stores it. */
    attach(svc: InteractionService): InteractionService {
      const handle = svc.onStateChanged.bind(svc)
      svc.onStateChanged = async (input) => {
        rows.set(input.sessionId, { ended: false, agentState: input.next })
        await handle(input)
      }
      return svc
    },
  }
}

function harness(
  options: {
    delivery?: (answer: string) => AnswerDeliveryResult
    transcript?: unknown[]
    /** Wire the driver's answers (`session.answer` commands, POD-8064): each order is recorded. */
    structured?: boolean
    /** Sessions whose delivery is routed through the runtime contract, as the
     *  composition root answers it (POD-3986, universal since POD-4280). */
    contractRouted?: boolean
    /** Sessions the causal runtime-event stream owns failures for (P2/7). */
    causalSessions?: SessionId[]
    /** Declaration-resolved driver family for the state-synthesis edge. */
    driverFamily?: SessionMeta['driverFamily']
    /** Wire the screen-read menu route, and say what the keystroke path
     *  answers. Absent means the build has no such route (POD-2414). */
    nativeMenu?: (input: {
      questions: readonly QuestionPrompt[]
      selections: readonly QuestionSelection[]
    }) => { ok: boolean; reason?: string }
  } = {},
) {
  const db = openMigratedTestDatabase()
  const store = new InteractionsRepository(
    workspaceQueries(stageASeam(db), SELF_HOSTED_WORKSPACE_ID),
  )
  const published: InteractionRow[] = []
  const delivered: string[] = []
  const sentBy: string[] = []
  const typedAtMenu: Array<readonly QuestionSelection[]> = []
  const answeredThroughContract: Array<{ interactionId: string; answer: unknown }> = []
  let clock = 0
  const sessions = storedSessions(store)
  // The machine process's delivery, passed to each call that may type an answer (POD-8167).
  const delivery: InteractionDelivery = {
    deliver: async (input) => {
      delivered.push(input.answer)
      sentBy.push(input.principal.kind)
      return options.delivery?.(input.answer) ?? { ok: true, via: 'menu', choices: [] }
    },
    ...(options.contractRouted !== undefined
      ? { contractRouted: () => options.contractRouted === true }
      : {}),
    ...(options.nativeMenu
      ? {
          deliverNativeMenu: (input: {
            questions: readonly QuestionPrompt[]
            selections: readonly QuestionSelection[]
          }) => {
            typedAtMenu.push(input.selections)
            // biome-ignore lint/style/noNonNullAssertion: guarded by the branch.
            return options.nativeMenu!(input)
          },
        }
      : {}),
  }
  const service = new InteractionService({
    store,
    ...sessions.deps,
    now: () => `2026-08-14T00:00:${String(clock++).padStart(2, '0')}.000Z`,
    publish: async (row) => {
      published.push(row)
    },
    readTranscript: async () => ({
      items: (options.transcript ?? []) as never,
    }),
    policyPrincipal: () => PRINCIPAL,
    causalFailuresOwned: (sessionId) => (options.causalSessions ?? []).includes(sessionId),
    ...(options.driverFamily !== undefined
      ? { driverFamilyForSession: () => options.driverFamily }
      : {}),
    ...(options.structured ? { driverAnswers: orderedAnswers(answeredThroughContract) } : {}),
  })
  const svc = deliveringThrough(service, delivery)
  sessions.attach(svc)
  return {
    svc,
    store,
    sessions,
    exit: sessions.exit,
    published,
    delivered,
    sentBy,
    typedAtMenu,
    answeredThroughContract,
  }
}

/**
 * The driver's answers as the composition wires them, minus the store: every session runs on
 * `m-1`, and each order (the claim's `session.answer` command) is recorded with the driver's id.
 */
function orderedAnswers(
  orders: Array<{ interactionId: string; answer: unknown }>,
  opts: { machine?: MachineId | undefined; refuse?: Error } = { machine: asMachineId('m-1') },
): NonNullable<ConstructorParameters<typeof InteractionService>[0]['driverAnswers']> {
  return {
    machineOf: async () => opts.machine,
    order: async (input) => {
      if (opts.refuse) throw opts.refuse
      orders.push({ interactionId: driverInteractionId(input.row), answer: input.answer })
    },
  }
}

const answerAs = async (svc: InteractionService, id: string, text: string) =>
  await svc.answer({ id, text, answeredBy: 'human', principal: PRINCIPAL })

describe('InteractionService — synthesis', () => {
  it('a permission prompt produces one durable, enumerable row', async () => {
    const { svc, published } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    const open = await svc.listOpen()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({
      kind: 'permission',
      sessionId: S,
      source: 'hook',
      answerable: 'keystroke-emulated',
      status: 'asked',
      payload: { toolName: 'Bash', inputSummary: 'ls' },
    })
    expect(published).toHaveLength(1)
  })

  it('an AskUserQuestion menu carries its options onto the row', async () => {
    const { svc } = harness({ transcript: [ASK_USER_QUESTION] })
    await svc.onStateChanged({ sessionId: S, next: questionState() })
    const [row] = await svc.listOpen()
    expect(row).toMatchObject({ kind: 'question', source: 'hook' })
    expect(row?.kind === 'question' && row.payload.questions[0]?.options).toEqual([
      { label: 'Postgres' },
      { label: 'SQLite' },
    ])
  })

  it('a re-observed CLASSIFIER ask does NOT mint a second row or re-announce', async () => {
    // The at-least-once defence: a re-rendered scraped menu is one ask.
    const scraped = (): AgentState =>
      state({
        phase: 'needs_user',
        stateSource: 'classifier',
        need: {
          kind: 'permission',
          ask: { toolName: 'Bash', detail: 'ls', canAlwaysAllow: false },
        },
      })
    const { svc, published } = harness()
    await svc.onStateChanged({ sessionId: S, next: scraped() })
    await svc.onStateChanged({ sessionId: S, next: scraped() })
    expect(await svc.listOpen()).toHaveLength(1)
    // A collapsed duplicate must not ping every surface again.
    expect(published).toHaveLength(1)
  })

  it('two sequential HOOK asks for the same tool stay two enumerable asks', async () => {
    // The other half of the rule, and the one a whole-payload fingerprint gets
    // wrong: a hook fires once per real ask, so a session running `Bash: ls`
    // twice is blocked twice. Merging them would answer the first and leave the
    // session stuck on a second nothing enumerates.
    const { svc } = harness()
    const first = permissionState()
    await svc.onStateChanged({ sessionId: S, next: first })
    const answered = state({ phase: 'working' })
    await svc.onStateChanged({ sessionId: S, next: answered })
    const second = { ...permissionState(), since: '2026-08-14T00:05:00.000Z' }
    await svc.onStateChanged({ sessionId: S, next: second })
    expect(await svc.listOpen()).toHaveLength(1)
    // Two rows overall: the first superseded when the session moved on, the
    // second open — not one row reused.
    expect(await svc.listForSession(S)).toHaveLength(2)
  })

  it('a re-observation of the SAME hook transition still collapses', async () => {
    // `since` is the transition instant, so a repeated observation of one
    // transition is one ask — the discriminator distinguishes asks, not frames.
    const { svc } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    expect(await svc.listForSession(S)).toHaveLength(1)
  })

  it('does not synthesize a classifier copy for a server-family session', async () => {
    const { svc } = harness({ driverFamily: 'server' })
    await svc.ask({
      interaction: {
        id: 'ixn_server',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'bash', canAlwaysAllow: true },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    await svc.onStateChanged({
      sessionId: S,
      next: state({
        phase: 'needs_user',
        stateSource: 'poll',
        need: {
          kind: 'permission',
          ask: { toolName: 'echo command', detail: 'echo command', canAlwaysAllow: false },
        },
      }),
    })
    expect(await svc.listOpen()).toHaveLength(1)
    expect((await svc.listOpen())[0]).toMatchObject({
      source: 'protocol',
      payload: { toolName: 'bash' },
    })
  })

  it('still synthesizes the classifier ask for a terminal-family session', async () => {
    const { svc } = harness({ driverFamily: 'terminal' })
    await svc.onStateChanged({ sessionId: S, next: questionState() })
    expect(await svc.listOpen()).toHaveLength(1)
    expect((await svc.listOpen())[0]).toMatchObject({
      source: 'screen-classifier',
      answerable: 'keystroke-emulated',
    })
  })

  it('a DIFFERENT ask on the same session expires the stale one', async () => {
    // Two open asks on one terminal session would both claim the same menu.
    const { svc } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState('ls') })
    const first = (await svc.listOpen())[0]!
    await svc.onStateChanged({
      sessionId: S,
      next: permissionState('rm -rf /'),
    })
    expect(await svc.listOpen()).toHaveLength(1)
    // SUPERSEDED, not expired — the session moved on to a different ask.
    expect(await svc.get(first.id)).toMatchObject({ status: 'superseded' })
  })

  it('leaving the asking state closes the open ask — whoever answered it', async () => {
    // Answered in the terminal by a human: the aggregate must stop claiming the
    // session is blocked, or it is lying about which sessions need attention.
    const { svc } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'working' }),
    })
    expect(await svc.listOpen()).toHaveLength(0)
  })

  it('a session exit expires everything it left behind', async () => {
    const { svc, exit } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    await exit(S)
    expect(await svc.listOpen()).toHaveLength(0)
    // EXPIRED here: the process died and took the menu with it.
    expect((await svc.listForSession(S))[0]).toMatchObject({ status: 'expired' })
  })

  it('never throws into the bus when synthesis faults', async () => {
    const { svc } = harness()
    // A transcript read that rejects must not break the state-change fan-out
    // the badge and the inbox ride on.
    const brokenStore = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    const broken = deliveringThrough(
      new InteractionService({
        store: brokenStore,
        ...storedSessions(brokenStore).deps,
        now: () => '2026-08-14T00:00:00.000Z',
        publish: async () => {},
        readTranscript: async () => {
          throw new Error('daemon offline')
        },
        policyPrincipal: () => PRINCIPAL,
      }),
      { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
    )
    await expect(
      broken.onStateChanged({ sessionId: S, next: questionState() }),
    ).resolves.toBeUndefined()
    void svc
  })
})

describe('InteractionService — the public ask() ingress', () => {
  it('preserves the caller\u2019s id — W3 mints ask:<transitionId> and must keep it', async () => {
    const { svc } = harness()
    const { row, inserted } = (await svc.ask({
      interaction: {
        id: 'ask:transition-7',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false },
        source: 'hook',
        answerable: 'keystroke-emulated',
      },
    }))!
    expect(inserted).toBe(true)
    expect(row.id).toBe('ask:transition-7')
    // That id is what the driver answers THROUGH later, so it has to survive.
    expect((await svc.listOpen()).map((i) => i.id)).toEqual(['ask:transition-7'])
  })

  it('honours a caller-supplied fingerprint rather than guessing one', async () => {
    const { svc } = harness()
    await svc.ask({
      interaction: {
        id: 'a',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
        fingerprint: 'provider-request-9',
      },
    })
    const second = await svc.ask({
      interaction: {
        id: 'b',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
        fingerprint: 'provider-request-9',
      },
    })
    expect(second?.inserted).toBe(false)
    expect(second?.row.id).toBe('a')
  })
})

describe('InteractionService — answering', () => {
  it('drives the native menu through the existing delivery path', async () => {
    const { svc, delivered } = harness({ transcript: [ASK_USER_QUESTION] })
    await svc.onStateChanged({ sessionId: S, next: questionState() })
    const id = (await svc.listOpen())[0]!.id
    const outcome = await answerAs(svc, id, 'Postgres')
    expect(outcome).toEqual({ ok: true })
    // 1-based index, which is what the digit path types.
    expect(delivered).toEqual(['1'])
    expect(await svc.get(id)).toMatchObject({
      status: 'answered',
      answeredBy: 'human',
      deliveredVia: 'menu',
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
    })
  })

  it('answering twice returns the typed error and delivers once', async () => {
    const { svc, delivered } = harness({ transcript: [ASK_USER_QUESTION] })
    await svc.onStateChanged({ sessionId: S, next: questionState() })
    const id = (await svc.listOpen())[0]!.id
    expect(await answerAs(svc, id, 'Postgres')).toEqual({ ok: true })
    expect(await answerAs(svc, id, 'SQLite')).toEqual({ ok: false, reason: 'already-answered' })
    // The whole point: a second delivery on a keystroke-emulated ask types
    // digits at a menu that has already moved.
    expect(delivered).toEqual(['1'])
  })

  it('REFUSES to answer a permission prompt by keystroke, and leaves it open', async () => {
    // POD-707: the native menu's ordinals vary per ask, so a denial can approve,
    // and always-allow must never be pressed programmatically. The refusal is
    // typed and — load-bearing — the ask STAYS OPEN, because a row marked
    // answered would drop out of `listOpen` and hide a session that is still
    // sitting on the prompt.
    const { svc, delivered } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    const id = (await svc.listOpen())[0]!.id
    const outcome = await answerAs(svc, id, 'allow')
    expect(outcome.ok).toBe(false)
    expect(outcome.ok === false && outcome.reason).toBe('not-yet-supported')
    expect(outcome.detail).toContain('POD-707')
    expect(delivered).toEqual([])
    expect((await svc.listOpen()).map((i) => i.id)).toEqual([id])
    expect(await svc.get(id)).toMatchObject({ status: 'asked' })
  })

  it('REFUSES a verdict on a plan in a terminal, sends nothing, and leaves the plan open', async () => {
    const { svc, delivered } = harness()
    const need = { kind: 'plan' as const, summary: '1. Add a.txt' }
    const since = '2026-09-15T00:00:00.000Z'
    await svc.onStateChanged({ sessionId: S, next: { state: 'blocked', since, need } })
    const id = (await svc.listOpen())[0]!.id
    for (const verdict of ['approve', 'reject', 'Split step 2 first']) {
      const outcome = await answerAs(svc, id, verdict)
      expect(outcome).toMatchObject({ ok: false, reason: 'not-yet-supported' })
      expect(outcome.detail).toContain('Answer it at the terminal')
    }
    expect(delivered).toEqual([])
    expect(await svc.get(id)).toMatchObject({ status: 'asked' })
    // It goes when the dialog does.
    const next: AgentState = { state: 'working', since: '2026-09-15T00:01:00.000Z' }
    await svc.onStateChanged({ sessionId: S, next })
    expect(await svc.listOpen()).toEqual([])
  })

  it('REFUSES a structured answer — no protocol driver exists yet', async () => {
    const { svc, store, delivered } = harness()
    await store.insert({
      id: 'ixn_structured',
      sessionId: S,
      kind: 'question',
      payload: {
        v: 1,
        questions: [{ question: 'Which?', multiSelect: false, previewLayout: false, options: [] }],
      },
      source: 'protocol',
      answerable: 'structured',
      fingerprint: 'fp-structured',
      askedAt: '2026-08-14T00:00:00.000Z',
    })
    const outcome = await svc.answer({
      id: 'ixn_structured',
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok === false && outcome.reason).toBe('not-yet-supported')
    expect(delivered).toEqual([])
    // W5/W6 replace this seam; until then the ask stays open.
    expect(await svc.get('ixn_structured')).toMatchObject({ status: 'asked' })
  })

  it('answering a SUPERSEDED ask reads as already-answered', async () => {
    // The common cause is a person answering at the terminal. "Expired" would
    // say the answer was too late for an ask nobody handled; "already answered"
    // says the true thing — somebody got there first.
    const { svc } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    const id = (await svc.listOpen())[0]!.id
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'working' }),
    })
    expect(await svc.get(id)).toMatchObject({ status: 'superseded' })
    expect(await answerAs(svc, id, 'allow')).toEqual({ ok: false, reason: 'already-answered' })
  })

  it('answering an expired ask returns `expired`, not `already-answered`', async () => {
    const { svc, exit } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    const id = (await svc.listOpen())[0]!.id
    await exit(S)
    expect(await answerAs(svc, id, 'allow')).toEqual({ ok: false, reason: 'expired' })
  })

  it('an unknown id is `unknown-interaction`', async () => {
    const { svc } = harness()
    expect(await answerAs(svc, 'ixn_nope', 'allow')).toEqual({
      ok: false,
      reason: 'unknown-interaction',
    })
  })

  it('an unresolvable answer refuses and leaves the ask OPEN', async () => {
    // A PREVIEW-LAYOUT question, which is the case that genuinely cannot take
    // free text: that dialog has no Other row (POD-770), so routing text
    // through one would select option 1 and throw the text away.
    const { svc, delivered } = harness({ transcript: [ASK_USER_QUESTION_PREVIEW] })
    await svc.onStateChanged({ sessionId: S, next: questionState() })
    const id = (await svc.listOpen())[0]!.id
    const outcome = await answerAs(svc, id, 'DuckDB')
    expect(outcome.ok).toBe(false)
    expect(delivered).toEqual([])
    // Still blocked, still enumerable — a refusal must not resolve the row.
    expect(await svc.listOpen()).toHaveLength(1)
  })

  it('refuses a typed answer whose kind does not match the ask', async () => {
    const { svc } = harness({ transcript: [ASK_USER_QUESTION] })
    await svc.onStateChanged({ sessionId: S, next: questionState() })
    const id = (await svc.listOpen())[0]!.id
    const outcome = await svc.answer({
      id,
      answer: { kind: 'recovery', choice: 'full-resume' },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome.ok).toBe(false)
    expect(await svc.listOpen()).toHaveLength(1)
  })

  it('a REFUSED delivery reopens the ask and says so', async () => {
    // REVERSED IN THE THIRD PASS, and the old expectation is worth stating: this
    // asserted `outcome.ok === true` with an apologetic detail, and left the row
    // resolved. Both halves were wrong for a REFUSAL. Every `ok: false` out of
    // the delivery gate is a pre-send guard — no live session, no pending
    // question, nothing matched — so nothing was typed, the session is still
    // sitting at the menu, and a card that disappears there is the exact lie
    // this issue exists to prevent.
    const { svc } = harness({
      delivery: () => ({ ok: false, message: 'session not running' }),
      transcript: [ASK_USER_QUESTION],
    })
    await svc.onStateChanged({ sessionId: S, next: questionState() })
    const id = (await svc.listOpen())[0]!.id
    const outcome = await answerAs(svc, id, 'Postgres')
    expect(outcome).toMatchObject({ ok: false, reason: 'delivery-failed' })
    expect(outcome.detail).toContain('session not running')
    // Still answerable, because nobody has answered it yet.
    expect(await svc.get(id)).toMatchObject({ status: 'asked' })
    expect(await svc.listOpen(S)).toHaveLength(1)
  })
})

describe('InteractionService — the default answer table', () => {
  it('auto-answers a recovery ask as policy, without a human', async () => {
    // STRUCTURED, since POD-2414's review round: a resume-time recovery is
    // answered by replying to the driver holding the handle in STARTING, and
    // the keystroke form of the same ask now refuses rather than prose-resuming
    // it. The policy behaviour under test — one entry, applied at ask time,
    // recorded as `policy` — is unchanged.
    const { svc, store } = harness({ structured: true })
    await store.insert({
      id: 'ixn_recovery',
      sessionId: S,
      kind: 'recovery',
      payload: { v: 1, reason: 'cache-miss', prompt: 'Resume?', offered: ['full-resume'] },
      source: 'protocol',
      answerable: 'structured',
      fingerprint: 'fp-recovery',
      askedAt: '2026-08-14T00:00:00.000Z',
    })
    const outcome = await svc.answer({
      id: 'ixn_recovery',
      answer: { kind: 'recovery', choice: 'full-resume' },
      answeredBy: 'policy',
      principal: PRINCIPAL,
    })
    // Ordered, not confirmed (POD-8064): the driver applies it as a machine command.
    expect(outcome).toEqual({ ok: true, ordered: true })
    expect(await svc.get('ixn_recovery')).toMatchObject({
      status: 'answered',
      answeredBy: 'policy',
      answer: { choice: 'full-resume' },
      deliveredVia: 'ordered',
    })
  })

  it('does NOT auto-answer a permission ask', async () => {
    const { svc } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    expect((await svc.listOpen())[0]).toMatchObject({ status: 'asked' })
  })
})

describe('InteractionService — needs-human failure materialization (POD-2414)', () => {
  it('a NON-auth error phase now produces an answerable row', async () => {
    // Before POD-2414 only an auth-shaped error class minted anything, so a
    // session stopped on billing sat there with nothing on any list.
    const { svc } = harness()
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'errored', error: { class: 'billing_error', retryable: false } }),
    })
    const [row] = await svc.listOpen()
    expect(row).toMatchObject({ kind: 'recovery', status: 'asked' })
    // Only what the answer path can perform — `abandon` was removed in the
    // review round because its one delivery route woke the session it claimed
    // to stop.
    expect(row?.kind === 'recovery' && row.payload.offered).toEqual(['full-resume'])
  })

  // A terminal agent whose turn failed takes a person's words at once and holds the server's
  // back (POD-9036): sent as the server's, "I signed in" would never arrive.
  it.each([
    ['authentication', { kind: 'login', outcome: 'completed' }, 'user'],
    ['authentication', { kind: 'login', outcome: 'cancelled' }, 'system'],
    ['billing_error', { kind: 'recovery', choice: 'full-resume' }, 'user'],
  ] as const)('after a failed turn (%s) the answer %o goes out as the message of: %s', async (errorClass, answer, sender) => {
    const { svc, delivered, sentBy } = harness()
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'errored', error: { class: errorClass, retryable: false } }),
    })
    const id = (await svc.listOpen())[0]!.id
    const person: InboxPrincipalReference = {
      kind: 'user',
      attribution: {
        actor: { kind: 'user', id: firstAdminMemberId() },
        onBehalfOf: firstAdminMemberId(),
      },
      principalRef: firstAdminMemberId(),
      delegation: null,
    }
    await svc.answer({ id, answer, answeredBy: 'human', principal: PRINCIPAL, person })
    expect(delivered).toHaveLength(1)
    expect(sentBy).toEqual([sender])
  })

  it('an auth error phase still produces exactly the login row it always did', async () => {
    const { svc } = harness()
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'errored', error: { class: 'authentication', retryable: false } }),
    })
    expect((await svc.listOpen())[0]).toMatchObject({
      kind: 'login',
      payload: { provider: 'authentication', reason: 'auth-expired' },
    })
  })

  it('a RETRYABLE error phase still mints nothing', async () => {
    const { svc } = harness()
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'errored', error: { class: 'overloaded', retryable: true } }),
    })
    expect(await svc.listOpen()).toHaveLength(0)
  })

  it('a needs_user phase Podium could NOT classify is still an enumerable ask', async () => {
    // The unreadable-prompt gap: `needs_user` with no `need` is the one phase
    // that literally means "a person has to act", and it used to produce
    // nothing — and then supersede whatever was open.
    const { svc } = harness()
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'needs_user', stateSource: 'poll' }),
    })
    const [row] = await svc.listOpen()
    expect(row).toMatchObject({ kind: 'question', status: 'asked' })
    expect(row?.kind === 'question' && row.payload.questions[0]?.options).toEqual([])
    expect(row?.kind === 'question' && row.payload.questions[0]?.question).toContain(
      'could not read',
    )
  })

  it('an unreadable prompt refuses a free-text answer and STAYS open', async () => {
    const { svc, delivered } = harness()
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'needs_user', stateSource: 'poll' }),
    })
    const id = (await svc.listOpen())[0]?.id ?? ''
    const outcome = await answerAs(svc, id, 'yes')
    expect(outcome.ok).toBe(false)
    expect(delivered).toEqual([])
    expect(await svc.get(id)).toMatchObject({ status: 'asked' })
  })

  it('a needs-human TURN FAILURE opens a row, and the next turn closes it', async () => {
    const { svc } = harness()
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:00.000Z',
      provider: 'claude',
      ev: { ev: 'failed', turnEpoch: 1, reason: 'auth-expired', disposition: 'needs-human' },
    })
    expect((await svc.listOpen())[0]).toMatchObject({ kind: 'login', source: 'protocol' })
    // A turn STARTING is proof the session is no longer waiting on a credential
    // — whoever refreshed it.
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:01:00.000Z',
      ev: { ev: 'started', turnEpoch: 2, origin: 'human' },
    })
    expect(await svc.listOpen()).toHaveLength(0)
  })

  it('the same failure repeated while open is ONE blocked session, not three', async () => {
    const { svc, published } = harness()
    const fail = async (at: string) =>
      await svc.onTurnEvent({
        sessionId: S,
        at,
        ev: {
          ev: 'failed',
          turnEpoch: 1,
          reason: 'context-overflow',
          disposition: 'needs-human',
        },
      })
    await fail('2026-08-14T00:00:00.000Z')
    await fail('2026-08-14T00:00:10.000Z')
    await fail('2026-08-14T00:00:20.000Z')
    expect(await svc.listOpen()).toHaveLength(1)
    expect(published).toHaveLength(1)
  })

  it('a turn boundary does NOT close a mid-turn permission ask', async () => {
    // `login`/`recovery` are what a turn boundary resolves. A permission ask IS
    // a turn in progress; closing it on a turn event would close it the instant
    // it was raised.
    const { svc } = harness()
    await svc.onStateChanged({ sessionId: S, next: permissionState() })
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:01:00.000Z',
      ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' },
    })
    expect(await svc.listOpen()).toHaveLength(1)
  })

  it('a terminal state change does NOT supersede a PROTOCOL-sourced ask', async () => {
    // The state path owns what it synthesized and nothing else. A driver's own
    // ask being wiped by an unrelated observation is a session blocked on a
    // prompt whose row vanished underneath it.
    const { svc } = harness()
    await svc.ask({
      interaction: {
        id: 'ixn_driver',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'edit', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'working' }),
    })
    expect(await svc.get('ixn_driver')).toMatchObject({ status: 'asked' })
  })

  it('a driver retiring its OWN ask closes the row', async () => {
    // The other half of the scoping rule: the state path no longer wipes a
    // protocol ask, so the driver's own resolution has to retire it — otherwise
    // a list whose promise is "these sessions are blocked" accumulates sessions
    // that are not.
    const { svc } = harness()
    await svc.ask({
      interaction: {
        id: 'ixn_driver',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'edit', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    await svc.onInteractionResolved({
      sessionId: S,
      // SUPERSEDED, not answered: the aggregate did not record the decision and
      // must not claim to know what it was.
      ev: { ev: 'answered', id: 'ixn_driver', answeredBy: 'human', at: '2026-08-14T00:01:00.000Z' },
    })
    expect(await svc.get('ixn_driver')).toMatchObject({ status: 'superseded' })
    expect(await svc.listOpen()).toHaveLength(0)
  })

  it('a resolution for another session’s row is ignored', async () => {
    const { svc } = harness()
    await svc.ask({
      interaction: {
        id: 'ixn_driver',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'edit', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    await svc.onInteractionResolved({
      sessionId: asSessionId('ses_other'),
      ev: { ev: 'expired', id: 'ixn_driver', at: '2026-08-14T00:01:00.000Z' },
    })
    expect(await svc.get('ixn_driver')).toMatchObject({ status: 'asked' })
  })

  it('a session exit still closes EVERYTHING, whatever raised it', async () => {
    const { svc, exit } = harness()
    await svc.ask({
      interaction: {
        id: 'ixn_driver',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'edit', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    await exit(S)
    expect(await svc.listOpen()).toHaveLength(0)
  })
})

describe('InteractionService — the POD-2414 adversarial review round', () => {
  it('a FAILED transcript read still leaves an enumerable blocked session', async () => {
    // P0/1. The read is an enrichment; letting it throw took the whole
    // synthesis down and stranded a live native menu with no row at all.
    const db = openMigratedTestDatabase()
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(db), SELF_HOSTED_WORKSPACE_ID),
    )
    let clock = 0
    const sessions = storedSessions(store)
    const service = deliveringThrough(
      new InteractionService({
        store,
        ...sessions.deps,
        now: () => `2026-08-14T00:00:${String(clock++).padStart(2, '0')}.000Z`,
        publish: async () => {},
        readTranscript: async () => {
          throw new Error('transcript rpc is down')
        },
        policyPrincipal: () => PRINCIPAL,
      }),
      { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
    )
    sessions.attach(service)
    await service.onStateChanged({ sessionId: S, next: questionState() })
    const open = await service.listOpen()
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ kind: 'question', status: 'asked' })
  })

  it('refuses a RESUME-TIME recovery by keystroke instead of prose-resuming it', async () => {
    // P0/2. `cache-miss` is asked while the handle is held in STARTING;
    // answering it means resolving that prompt, and prose over the durable send
    // path only queues a turn behind it.
    const { svc, store, delivered } = harness()
    await store.insert({
      id: 'ixn_resume',
      sessionId: S,
      kind: 'recovery',
      payload: { v: 1, reason: 'cache-miss', prompt: 'Resume?', offered: ['full-resume'] },
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-resume',
      askedAt: '2026-08-14T00:00:00.000Z',
    })
    const outcome = await svc.answer({
      id: 'ixn_resume',
      answer: { kind: 'recovery', choice: 'full-resume' },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok === false && outcome.reason).toBe('not-yet-supported')
    expect(delivered).toEqual([])
    expect(await svc.get('ixn_resume')).toMatchObject({ status: 'asked' })
  })

  it('a FAILURE recovery is still answerable — it is not holding a handle open', async () => {
    const { svc, delivered } = harness()
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:00.000Z',
      ev: { ev: 'failed', turnEpoch: 1, reason: 'context-overflow', disposition: 'needs-human' },
    })
    const id = (await svc.listOpen())[0]?.id ?? ''
    const outcome = await svc.answer({
      id,
      answer: { kind: 'recovery', choice: 'full-resume' },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome.ok).toBe(true)
    expect(delivered).toEqual(['Continue where you left off.'])
  })

  it("a driver's answer is ORDERED: the claim and its command, nothing awaited", async () => {
    // POD-8064. What the driver then says is the command's end (`answer-command.test.ts`): a
    // proven refusal reopens the row there, exactly as the old round trip did here.
    const { svc: service, answeredThroughContract: orders } = harness({ structured: true })
    await service.ask({
      interaction: {
        id: 'ixn_structured',
        sessionId: S,
        kind: 'question',
        payload: { v: 1, questions: [] },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    const answer = { kind: 'question' as const, selections: [{ optionIndices: [1] }] }
    expect(
      await service.answer({
        id: 'ixn_structured',
        answer,
        answeredBy: 'human',
        principal: PRINCIPAL,
      }),
    ).toEqual({ ok: true, ordered: true })
    expect(orders).toEqual([{ interactionId: 'ixn_structured', answer }])
    expect(await service.get('ixn_structured')).toMatchObject({
      status: 'answered',
      deliveredVia: 'ordered',
    })
    // A second answer loses the claim and orders nothing.
    expect(
      await service.answer({
        id: 'ixn_structured',
        answer,
        answeredBy: 'human',
        principal: PRINCIPAL,
      }),
    ).toEqual({ ok: false, reason: 'already-answered' })
    expect(orders).toHaveLength(1)
  })

  it('an order the mechanism refuses rolls the claim back: the ask stays open', async () => {
    const db = openMigratedTestDatabase()
    const queries = workspaceQueries(stageASeam(db), SELF_HOSTED_WORKSPACE_ID)
    const store = new InteractionsRepository(queries)
    const service = deliveringThrough(
      new InteractionService({
        store,
        ...storedSessions(store).deps,
        now: () => '2026-08-14T00:00:10.000Z',
        readTranscript: async () => ({ items: [] }),
        policyPrincipal: () => PRINCIPAL,
        transact: async (work) => await queries.createOrJoinTransaction(work),
        driverAnswers: orderedAnswers([], {
          machine: asMachineId('m-1'),
          refuse: new Error('16 commands already wait in session:ses_1'),
        }),
      }),
      { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
    )
    await service.ask({
      interaction: {
        id: 'ixn_refused',
        sessionId: S,
        kind: 'question',
        payload: { v: 1, questions: [] },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    const outcome = await service.answer({
      id: 'ixn_refused',
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome).toMatchObject({ ok: false, reason: 'delivery-failed' })
    expect(outcome.ok === false && outcome.detail).toContain('16 commands already wait')
    expect(await service.get('ixn_refused')).toMatchObject({ status: 'asked' })
  })

  it('a session that runs nowhere: the claim retires `expired`, as the old delivery said', async () => {
    const { store, sessions } = harness()
    const service = deliveringThrough(
      new InteractionService({
        store,
        ...sessions.deps,
        now: () => '2026-08-14T00:00:10.000Z',
        readTranscript: async () => ({ items: [] }),
        policyPrincipal: () => PRINCIPAL,
        driverAnswers: orderedAnswers([], { machine: undefined }),
      }),
      { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
    )
    await service.ask({
      interaction: {
        id: 'ixn_nowhere',
        sessionId: S,
        kind: 'question',
        payload: { v: 1, questions: [] },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    expect(
      await service.answer({
        id: 'ixn_nowhere',
        answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
        answeredBy: 'human',
        principal: PRINCIPAL,
      }),
    ).toEqual({ ok: false, reason: 'expired' })
    expect(await service.get('ixn_nowhere')).toMatchObject({
      status: 'expired',
      deliveredVia: 'unverified',
    })
  })
  /** A harness whose transcript read waits until the test releases it. */
  function heldRead() {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: () => void = () => {}
    const reading = new Promise<void>((resolve) => {
      entered = resolve
    })
    const db = openMigratedTestDatabase()
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(db), SELF_HOSTED_WORKSPACE_ID),
    )
    const published: InteractionRow[] = []
    const sessions = storedSessions(store)
    const svc = deliveringThrough(
      new InteractionService({
        store,
        ...sessions.deps,
        now: () => '2026-08-14T00:00:00.000Z',
        publish: async (row) => {
          published.push(row)
        },
        readTranscript: async () => {
          entered()
          await gate
          return { items: [] as never }
        },
        policyPrincipal: () => PRINCIPAL,
      }),
      { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
    )
    sessions.attach(svc)
    return { svc, store, sessions, published, release, reading }
  }

  it('a slow question read cannot strand a card on a session that moved on', async () => {
    // THE INTERLEAVING, DRIVEN (POD-2414 re-verdict, P1/5; POD-8108). Synthesizing a question
    // awaits the transcript; a `working` state stored and handled meanwhile finds no row to
    // close. The question's insert transaction then reads `working` as the stored state, so it
    // inserts nothing: no card says "blocked" about a session that runs.
    const { svc, release, reading } = heldRead()
    const asking = svc.onStateChanged({ sessionId: S, next: questionState() })
    await reading
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'working', since: '2026-08-14T00:00:05.000Z' }),
    })
    release()
    await asking
    expect(await svc.listOpen(S)).toEqual([])
  })

  it('a session that EXITS during a slow read is not left holding an ask', async () => {
    // THE SAME INTERLEAVING WITH THE EXIT (POD-2414 third pass): the exit's close found nothing
    // open, and the question's insert transaction reads an ended session, so it inserts nothing.
    const { svc, sessions, release, reading } = heldRead()
    const asking = svc.onStateChanged({ sessionId: S, next: questionState() })
    await reading
    await sessions.exit(S)
    release()
    await asking
    expect(await svc.listOpen(S)).toEqual([])
    expect(await svc.listForSession(S)).toEqual([])
  })

  it('a TURN FAILURE beside a slow question synthesis: both asks are recorded', async () => {
    // Without the per-session chain the two ingresses run side by side (POD-8108): neither
    // waits for the other, and each records its own ask.
    const { svc, published, release, reading } = heldRead()
    const asking = svc.onStateChanged({ sessionId: S, next: questionState() })
    await reading
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:30.000Z',
      provider: 'claude',
      ev: { ev: 'failed', turnEpoch: 1, reason: 'auth-expired', disposition: 'needs-human' },
    })
    release()
    await asking
    expect(published.map(({ kind, status }) => ({ kind, status }))).toEqual([
      { kind: 'login', status: 'asked' },
      { kind: 'question', status: 'asked' },
    ])
  })

  it('a failed turn opens no ask once a later turn is stored', async () => {
    // The turn-failure opener's own stored fact (POD-8108): the runtime event checkpoint. A later
    // turn's start moved it past the failed turn, and that start closes such an ask.
    const { svc, sessions } = heldRead()
    sessions.turn(S, 2)
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:30.000Z',
      ev: { ev: 'failed', turnEpoch: 1, reason: 'auth-expired', disposition: 'needs-human' },
    })
    expect(await svc.listOpen(S)).toEqual([])
    sessions.turn(S, 3)
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:40.000Z',
      ev: { ev: 'failed', turnEpoch: 3, reason: 'auth-expired', disposition: 'needs-human' },
    })
    expect(await svc.listOpen(S)).toMatchObject([{ kind: 'login' }])
  })

  it('a turn boundary marks an ordered policy answer overtaken, so its failure cannot reopen it', async () => {
    // P1/5, with no memory (POD-8064). The row is `answered` while its command is out, so no
    // closer can supersede it; the closer MARKS it (`expiredAt`) and the command's end reads the
    // mark (`answer-command.test.ts`). A restart loses nothing.
    const { svc, store, answeredThroughContract } = harness({ structured: true })
    await svc.ask({
      interaction: {
        id: 'ixn_overtaken',
        sessionId: S,
        kind: 'recovery',
        payload: { v: 1, reason: 'cache-miss', prompt: 'Resume?', offered: ['full-resume'] },
        source: 'hook',
        answerable: 'structured',
      },
    })
    expect(answeredThroughContract).toHaveLength(1)
    expect((await store.get('ixn_overtaken'))?.expiredAt).toBeNull()
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:30.000Z',
      ev: { ev: 'started', turnEpoch: 2, origin: 'human' },
    })
    const row = await store.get('ixn_overtaken')
    expect(row).toMatchObject({ status: 'answered', deliveredVia: 'ordered' })
    expect(row?.expiredAt).not.toBeNull()
    expect(await svc.listOpen()).toHaveLength(0)
  })

  it('a closer that does not own the row leaves its mark off', async () => {
    const { svc, store, exit } = harness({ structured: true })
    await svc.ask({
      interaction: {
        id: 'ixn_question_out',
        sessionId: S,
        kind: 'question',
        payload: { v: 1, questions: [] },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    await svc.answer({
      id: 'ixn_question_out',
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    // A turn boundary resolves only `login` and `recovery` asks.
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:30.000Z',
      ev: { ev: 'completed', turnEpoch: 2, verdict: 'done' },
    })
    expect((await store.get('ixn_question_out'))?.expiredAt).toBeNull()
    // The session's exit passes every row.
    await exit(S)
    expect((await store.get('ixn_question_out'))?.expiredAt).not.toBeNull()
  })
  it('a session with a CAUSAL stream does not mint from the errored shadow', async () => {
    // REPLACES the arrival-order mechanism (POD-2414 re-verdict, P2/7). A driver
    // reports `turn/failed` with a real disposition and then the SAME failure
    // reappears as `errored` with only a boolean. The old fix remembered "a
    // fatal arrived" in memory, which assumed the causal event was projected
    // first — the board projector is one async global drain, so it may not be —
    // and lost the answer on restart. Provenance does not depend on either:
    // this session HAS a causal stream, so that stream owns its failures.
    const { svc } = harness({ causalSessions: [S] })
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:00.000Z',
      ev: { ev: 'failed', turnEpoch: 1, reason: 'provider-error', disposition: 'fatal' },
    })
    expect(await svc.listOpen()).toHaveLength(0)
    // THE SHADOW ARRIVES SECOND — the ordering the old bit needed.
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'errored', error: { class: 'provider_refusal', retryable: false } }),
    })
    expect(await svc.listOpen()).toHaveLength(0)
  })

  it('suppression does not depend on the causal event arriving FIRST', async () => {
    // The interleaving the in-memory bit got wrong: the shadow lands before the
    // causal event is projected. Provenance is a durable property of the
    // session, so the order cannot change the answer.
    const { svc } = harness({ causalSessions: [S] })
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'errored', error: { class: 'provider_refusal', retryable: false } }),
    })
    expect(await svc.listOpen()).toHaveLength(0)
  })

  it('a session with NO causal stream still mints from the errored state', async () => {
    // The case this issue exists for: hook-driven Claude has no causal stream,
    // so the state path is the only evidence there is and must keep working.
    const { svc } = harness()
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'errored', error: { class: 'billing_error', retryable: false } }),
    })
    expect(await svc.listOpen()).toHaveLength(1)
  })
})

describe('InteractionService — STARTING recovery (POD-2414)', () => {
  const recoveryRow = (reason: 'cache-miss' | 'context-overflow') => ({
    id: `ixn_${reason}`,
    sessionId: S,
    kind: 'recovery' as const,
    payload: { v: 1, reason, prompt: 'Resume?', offered: ['full-resume', 'abandon'] },
    source: 'hook' as const,
    answerable: 'keystroke-emulated' as const,
    fingerprint: `fp-${reason}`,
    askedAt: '2026-08-14T00:00:00.000Z',
  })

  it('a STRUCTURED resume-time recovery auto-answers over its own protocol', async () => {
    // The kind the spec is about: asked while the handle is STARTING, answered
    // by replying to the driver holding it (its `session.answer` command). The
    // keystroke form of the same ask has no such route and is refused — see the
    // review-round block above.
    const { svc, answeredThroughContract } = harness({ structured: true })
    await svc.ask({
      interaction: {
        id: 'ixn_starting',
        sessionId: S,
        kind: 'recovery',
        payload: { v: 1, reason: 'cache-miss', prompt: 'Resume?', offered: ['full-resume'] },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    expect(answeredThroughContract.map((each) => each.answer)).toEqual([
      { kind: 'recovery', choice: 'full-resume' },
    ])
    expect(await svc.listOpen()).toHaveLength(0)
  })
  it('a THROWN keystroke send stays resolved, because it may have landed', async () => {
    // THE LINE THIS PAIR DRAWS (POD-2414 third pass). This test used to feed a
    // REFUSAL and conclude that keystroke failures are unprovable in general.
    // They are not: a refusal is a pre-send guard and proves nothing was typed
    // (see the reopen test above). A THROW is the genuinely unknowable case —
    // the reply may have been applied and the transport lost on the way back —
    // so the claim and `unverified` stay, because reopening could put a second
    // set of digits into a menu that already moved.
    const { svc, store } = harness({
      delivery: () => {
        throw new Error('relay died mid-send')
      },
    })
    await store.insert(recoveryRow('context-overflow'))
    const outcome = await svc.answer({
      id: 'ixn_context-overflow',
      answer: { kind: 'recovery', choice: 'full-resume' },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    // The row keeps its claim, and the CALLER is still told it failed — the
    // half that used to report `ok: true`.
    expect(outcome).toMatchObject({ ok: false, reason: 'delivery-failed' })
    expect(await svc.get('ixn_context-overflow')).toMatchObject({
      status: 'answered',
      answeredBy: 'human',
      deliveredVia: 'unverified',
    })
    expect(await svc.listOpen(S)).toEqual([])
  })

  it('a FAILURE recovery is never auto-answered — that is the retry loop', async () => {
    const { svc, delivered } = harness()
    // Through the same ingress the failure gate uses, so the default table sees
    // it exactly as production does.
    await svc.onTurnEvent({
      sessionId: S,
      at: '2026-08-14T00:00:30.000Z',
      ev: {
        ev: 'failed',
        turnEpoch: 1,
        reason: 'context-overflow',
        disposition: 'needs-human',
      },
    })
    expect(delivered).toEqual([])
    expect(await svc.listOpen()).toHaveLength(1)
    expect((await svc.listOpen())[0]).toMatchObject({ kind: 'recovery', status: 'asked' })
  })
})

describe('InteractionService — answering a screen-drawn dialog (POD-2414)', () => {
  /** Claude's onboarding dialog as the classifier reports it: a needs_user
   *  question whose options ride on the STATE, because the CLI drew the dialog
   *  itself and filed no AskUserQuestion in the transcript. */
  const dialogState = (): AgentState =>
    state({
      phase: 'needs_user',
      stateSource: 'classifier',
      need: {
        kind: 'question',
        summary: 'Set up auto mode for your environment?',
        interview: {
          questions: [
            {
              question: 'Set up auto mode for your environment?',
              options: [{ label: 'Set it up' }, { label: "Don't show again" }],
            },
          ],
        },
      },
    })

  it('answers it at its own menu, never through the transcript', async () => {
    // THE OPERATOR'S COMPLAINT, END TO END: a dialog that blocked every turn
    // they sent, with no way to answer it from the app.
    const { svc, delivered, typedAtMenu } = harness({ nativeMenu: () => ({ ok: true }) })
    await svc.onStateChanged({ sessionId: S, next: dialogState() })
    const [row] = await svc.listOpen(S)
    expect(row).toMatchObject({ kind: 'question', source: 'screen-classifier' })

    const outcome = await svc.answer({
      // biome-ignore lint/style/noNonNullAssertion: asserted open above.
      id: row!.id,
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome).toEqual({ ok: true })
    // It went to the menu the ask read, carrying the human's actual choice...
    expect(typedAtMenu).toEqual([[{ optionIndices: [1] }]])
    // ...and NOT to the prose route, which would have matched the answer against
    // a transcript that has nothing to do with this dialog.
    expect(delivered).toEqual([])
    // biome-ignore lint/style/noNonNullAssertion: asserted open above.
    expect(await svc.get(row!.id)).toMatchObject({ status: 'answered', deliveredVia: 'menu' })
    expect(await svc.listOpen(S)).toEqual([])
  })

  it('a REFUSED menu answer reopens the ask — nothing was typed', async () => {
    const { svc } = harness({
      nativeMenu: () => ({ ok: false, reason: 'no menu on screen (state=working)' }),
    })
    await svc.onStateChanged({ sessionId: S, next: dialogState() })
    const [row] = await svc.listOpen(S)
    const outcome = await svc.answer({
      // biome-ignore lint/style/noNonNullAssertion: asserted open above.
      id: row!.id,
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome).toMatchObject({ ok: false, reason: 'delivery-failed' })
    // The dialog is still on screen, so the card has to come back.
    expect(await svc.listOpen(S)).toHaveLength(1)
    // biome-ignore lint/style/noNonNullAssertion: asserted open above.
    expect(await svc.get(row!.id)).toMatchObject({ status: 'asked' })
  })

  it('a build with NO menu route refuses rather than accepting what it cannot type', async () => {
    // The honest fallback: without the route wired, the prose gate is asked and
    // reports that it found no AskUserQuestion to match against — which is
    // exactly what a screen-drawn dialog produces.
    const { svc } = harness({
      delivery: () => ({
        ok: false,
        message: 'no pending AskUserQuestion found in the transcript tail',
      }),
    })
    await svc.onStateChanged({ sessionId: S, next: dialogState() })
    const [row] = await svc.listOpen(S)
    const outcome = await svc.answer({
      // biome-ignore lint/style/noNonNullAssertion: asserted open above.
      id: row!.id,
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome).toMatchObject({ ok: false, reason: 'delivery-failed' })
    expect(await svc.listOpen(S)).toHaveLength(1)
  })

  it('a TRANSCRIPT-backed question still goes the prose route', async () => {
    // The route is chosen by provenance, and a hook-sourced AskUserQuestion has
    // a real tool call behind it. Nothing about the established path changes.
    const { svc, delivered, typedAtMenu } = harness({
      transcript: [ASK_USER_QUESTION],
      nativeMenu: () => ({ ok: true }),
    })
    await svc.onStateChanged({
      sessionId: S,
      next: state({ phase: 'needs_user', stateSource: 'hook', need: { kind: 'question' } }),
    })
    const [row] = await svc.listOpen(S)
    // biome-ignore lint/style/noNonNullAssertion: asserted open above.
    await answerAs(svc, row!.id, 'Postgres')
    expect(typedAtMenu).toEqual([])
    expect(delivered).toEqual(['1'])
  })
})

describe('InteractionsRepository', () => {
  const row = (id: string, fingerprint: string, sessionId: SessionId = S) => ({
    id,
    sessionId,
    kind: 'permission' as const,
    payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false },
    source: 'hook' as const,
    answerable: 'keystroke-emulated' as const,
    fingerprint,
    askedAt: '2026-08-14T00:00:00.000Z',
  })

  it('collapses a duplicate open fingerprint and reports it as not inserted', async () => {
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    expect((await store.insert(row('a', 'fp'))).inserted).toBe(true)
    const second = await store.insert(row('b', 'fp'))
    expect(second?.inserted).toBe(false)
    expect(second?.row.id).toBe('a')
    expect(await store.listOpen()).toHaveLength(1)
  })

  it('lets the SAME question be asked again once the first is resolved', async () => {
    // A long session hits the same permission prompt repeatedly and each one
    // needs its own answer — which is why the unique index is partial.
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    await store.insert(row('a', 'fp'))
    await store.answer({
      id: 'a',
      answer: { kind: 'permission', decision: 'allow-once' },
      answeredBy: 'human',
      deliveredVia: 'menu',
      at: '2026-08-14T00:01:00.000Z',
    })
    expect((await store.insert(row('b', 'fp'))).inserted).toBe(true)
    expect(await store.listOpen()).toHaveLength(1)
  })

  it('does not collapse the same fingerprint across sessions', async () => {
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    await store.insert(row('a', 'fp'))
    expect((await store.insert(row('b', 'fp', asSessionId('ses_2')))).inserted).toBe(true)
  })

  it('recordDelivery lands on an ALREADY-ANSWERED row', async () => {
    // Regression: the delivery outcome used to be written by a second
    // `answer()`, whose `WHERE status = 'asked'` guard — the idempotency claim —
    // matched nothing by then, so every successfully delivered answer stayed
    // recorded as `unverified`.
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    await store.insert(row('a', 'fp'))
    await store.answer({
      id: 'a',
      answer: { kind: 'permission', decision: 'allow-once' },
      answeredBy: 'human',
      deliveredVia: 'unverified',
      at: '2026-08-14T00:01:00.000Z',
    })
    expect(await store.recordDelivery('a', 'menu')).toBe(true)
    expect(await store.get('a')).toMatchObject({ deliveredVia: 'menu' })
  })

  it('recordDelivery does NOT resurrect an expired row', async () => {
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    await store.insert(row('a', 'fp'))
    await store.close('a', 'expired', '2026-08-14T00:01:00.000Z')
    expect(await store.recordDelivery('a', 'menu')).toBe(false)
  })

  it('answer() is the idempotency guarantee — the second conditional update loses', async () => {
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    await store.insert(row('a', 'fp'))
    const claim = async () =>
      await store.answer({
        id: 'a',
        answer: { kind: 'permission', decision: 'deny' },
        answeredBy: 'human',
        deliveredVia: 'menu',
        at: '2026-08-14T00:01:00.000Z',
      })
    expect(await claim()).toBe(true)
    expect(await claim()).toBe(false)
  })

  it('prunes resolved rows and NEVER open ones', async () => {
    const store = new InteractionsRepository(
      workspaceQueries(stageASeam(openMigratedTestDatabase()), SELF_HOSTED_WORKSPACE_ID),
    )
    await store.insert(row('open', 'fp1'))
    await store.insert(row('done', 'fp2'))
    await store.close('done', 'expired', '2026-08-14T00:00:30.000Z')
    expect(await store.pruneResolvedBefore('2026-08-14T01:00:00.000Z')).toBe(1)
    // An ask nobody answered is the one thing this table must not forget.
    expect(await store.listOpen()).toHaveLength(1)
  })
})

/**
 * `publish` is `InteractionFeed.publish` at the composition root (relay.ts) — an
 * `async` function whose promise every one of the ten call sites used to
 * discard, because the dep was typed `=> void` (POD-3820 made it
 * `Promise<void>`). Under the async store executor that
 * discarded transaction JOINS whatever span the mutation is running in, as a
 * savepoint: the mutation's next statement addresses a frame with an open child
 * and is refused, and the savepoint dies when the span closes [POD-3806].
 *
 * The span here is the caller's, not the service's: interaction mutations reach
 * this aggregate from inside the relay's write path. The publish below is
 * production-shaped — it opens a REAL store transaction — which is exactly what
 * a `vi.fn()` stub cannot show.
 */
describe('InteractionService under the async store (POD-3806)', () => {
  async function spanHarness() {
    const store = await openTestStore(':memory:')
    await seedLiveSession(store, S)
    const published: InteractionRow[] = []
    let clock = 0
    const svc = deliveringThrough(
      new InteractionService({
        // The store's own repository, so the ask's statements run in the span it opens on
        // either engine (POD-6994).
        store: store.interactions,
        ...storedSessionDeps(store),
        now: () => `2026-08-14T00:00:${String(clock++).padStart(2, '0')}.000Z`,
        publish: async (row) => {
          published.push(row)
          // AWAITED, exactly as the composition root's `interactionFeed.publish`
          // is now that the dep returns `Promise<void>` (POD-3820). Dropping it
          // here would model a wiring the compiler no longer accepts.
          await store.transact(async () => {
            await store.issues.getIssue(asIssueId('iss_publish'))
          })
        },
        readTranscript: async () => ({ items: [] as never }),
        policyPrincipal: () => PRINCIPAL,
        causalFailuresOwned: () => false,
      }),
      { deliver: async () => ({ ok: true, via: 'menu', choices: [] }) },
    )
    return { svc, store, published }
  }

  it('a publish that opens a transaction does not break the span the ask runs in', async () => {
    const { svc, store, published } = await spanHarness()

    await store.transact(async () => {
      await svc.ask({
        interaction: {
          id: 'ixn_span',
          sessionId: S,
          kind: 'permission',
          payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false },
          source: 'hook',
          answerable: 'keystroke-emulated',
        },
      })
      // The statement the lock bug died on: same span, after the publish.
      await store.issues.getIssue(asIssueId('iss_after'))
    })

    expect(published).toHaveLength(1)
  })
})

/**
 * A CONTRACT SESSION'S MENU IS THE DRIVER'S TO PRESS (POD-3986).
 *
 * The driver implements `answer()`, and until this the server never called it
 * for the terminal family: a terminal ask is raised `keystroke-emulated`, and
 * only `structured` rows took the gateway. Everything else fell to
 * `deliverNativeMenu` — the server's own Claude-specific keystroke script,
 * which writes PTY bytes with no contract gate in front of it. On a
 * contract-routed session that is the server reaching around the driver that
 * owns the session's input.
 */
describe('InteractionService — a contract session answers through its driver (POD-3986)', () => {
  const menuState = (): AgentState =>
    state({
      phase: 'needs_user',
      stateSource: 'classifier',
      need: {
        kind: 'question',
        summary: 'Which database?',
        interview: {
          questions: [
            { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
          ],
        },
      },
    })

  // As recorded with Claude Code: a plan arrives as the agent's own word and as a permission
  // request for its tool, which the terminal driver raises too. Older ones say only the second.
  it.each<[string, NonNullable<AgentState['need']>]>([
    ['the agent says it itself', { kind: 'plan', summary: '1. Add a.txt' }],
    [
      'only its permission request does',
      { kind: 'permission', ask: { toolName: 'ExitPlanMode', detail: '1. Add a.txt' } },
    ],
  ])('a plan is one plan card, whichever channel is first, when %s', async (_what, need) => {
    const next: AgentState = { state: 'blocked', since: '2026-09-15T00:00:00.000Z', need }
    const driverAsks = {
      sessionId: S,
      ev: {
        ev: 'asked' as const,
        interaction: {
          id: 'ask:plan',
          sessionId: S,
          kind: 'permission' as const,
          payload: { v: 1 as const, toolName: 'ExitPlanMode', canAlwaysAllow: false },
          askedAt: '2026-09-15T00:00:00.000Z',
          source: 'hook' as const,
          answerable: 'keystroke-emulated' as const,
        },
      },
    }
    for (const driverFirst of [true, false]) {
      const { svc } = harness({ structured: true, contractRouted: true })
      if (driverFirst) await svc.onInteractionResolved(driverAsks)
      await svc.onStateChanged({ sessionId: S, next })
      if (!driverFirst) await svc.onInteractionResolved(driverAsks)
      // Reported again: still the one card.
      await svc.onStateChanged({ sessionId: S, next })
      expect(await svc.listOpen(S)).toMatchObject([
        { kind: 'plan-approval', payload: { plan: '1. Add a.txt' } },
      ])
      await svc.onStateChanged({ sessionId: S, next: state({ phase: 'working' }) })
      expect(await svc.listOpen(S)).toEqual([])
    }
  })

  it('a menu its restarted driver no longer knows closes with a newer state that asks nothing', async () => {
    const { svc } = harness({ structured: true, contractRouted: true })
    const askedAt = '2026-09-15T00:00:10.000Z'
    await svc.onInteractionResolved({
      sessionId: S,
      ev: {
        ev: 'asked',
        interaction: {
          id: 'ask:before-the-restart',
          sessionId: S,
          kind: 'permission',
          payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false },
          askedAt,
          source: 'hook',
          answerable: 'keystroke-emulated',
        },
      },
    })
    const told = async (next: AgentState) => {
      await svc.onStateChanged({ sessionId: S, next })
      return (await svc.listOpen(S)).length
    }
    // Still true: the turn before the menu, the menu itself, and a restart that knows nothing yet.
    expect(await told({ state: 'working', since: '2026-09-15T00:00:01.000Z' })).toBe(1)
    const need = { kind: 'permission' as const, ask: { toolName: 'Bash' } }
    expect(await told({ state: 'blocked', since: '2026-09-15T00:00:10.080Z', need })).toBe(1)
    expect(await told({ state: 'unknown', since: '2026-09-15T00:01:00.000Z' })).toBe(1)
    // Answered in the terminal. The driver closes the id it gave the menu after its restart.
    await svc.onInteractionResolved({
      sessionId: S,
      ev: { ev: 'answered', id: 'ask:after-the-restart', answeredBy: 'human', at: askedAt },
    })
    expect(await told({ state: 'working', since: '2026-09-15T00:02:00.000Z' })).toBe(0)
  })

  it('sends a keystroke-emulated menu answer to the driver, not the server script', async () => {
    const { svc, delivered, typedAtMenu, answeredThroughContract } = harness({
      structured: true,
      contractRouted: true,
      nativeMenu: () => ({ ok: true }),
    })
    await svc.onStateChanged({ sessionId: S, next: menuState() })
    expect(await svc.listOpen(S)).toEqual([])
    await svc.onInteractionResolved({
      sessionId: S,
      ev: {
        ev: 'asked',
        interaction: {
          id: 'ask:driver-menu',
          sessionId: S,
          kind: 'question',
          payload: {
            v: 1,
            questions: [
              {
                question: 'Which database?',
                multiSelect: false,
                previewLayout: false,
                options: [{ label: 'Postgres' }, { label: 'SQLite' }],
              },
            ],
          },
          askedAt: '2026-09-15T00:00:00.000Z',
          source: 'screen-classifier',
          answerable: 'keystroke-emulated',
        },
      },
    })
    const [row] = await svc.listOpen(S)
    expect(row).toMatchObject({ kind: 'question', answerable: 'keystroke-emulated' })

    const outcome = await svc.answer({
      // biome-ignore lint/style/noNonNullAssertion: asserted open above.
      id: row!.id,
      answer: { kind: 'question', selections: [{ optionIndices: [2] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })

    expect(outcome).toEqual({ ok: true, ordered: true })
    // The DRIVER was asked, by the ask's own id — the identity it answers through.
    expect(answeredThroughContract).toEqual([
      // biome-ignore lint/style/noNonNullAssertion: asserted open above.
      {
        interactionId: row!.id,
        answer: { kind: 'question', selections: [{ optionIndices: [2] }] },
      },
    ])
    // And NOTHING went down either server-side keystroke route.
    expect(typedAtMenu).toEqual([])
    expect(delivered).toEqual([])
  })

  it('leaves a non-contract session on the server keystroke route, unchanged', async () => {
    const { svc, typedAtMenu, answeredThroughContract } = harness({
      structured: true,
      contractRouted: false,
      nativeMenu: () => ({ ok: true }),
    })
    await svc.onStateChanged({ sessionId: S, next: menuState() })
    const [row] = await svc.listOpen(S)

    const outcome = await svc.answer({
      // biome-ignore lint/style/noNonNullAssertion: asserted open above.
      id: row!.id,
      answer: { kind: 'question', selections: [{ optionIndices: [2] }] },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })

    expect(outcome).toEqual({ ok: true })
    expect(answeredThroughContract).toEqual([])
    expect(typedAtMenu).toEqual([[{ optionIndices: [2] }]])
  })

  /**
   * PROSE IS NOT A MENU. A recovery ask is materialized from a failed turn: no
   * request id is held open for it, and its answer is "continue where you left
   * off" over the durable send path. Routing it to the driver would hand a
   * driver an id it has never seen — which service.ts's own synthesis comment
   * says is the reason these are not raised `structured` in the first place.
   */
  it('keeps a prose recovery answer on the durable send path', async () => {
    const { svc, delivered, answeredThroughContract } = harness({
      structured: true,
      contractRouted: true,
      causalSessions: [S],
    })
    await svc.onTurnEvent({
      sessionId: S,
      ev: { ev: 'failed', turnEpoch: 1, reason: 'context-overflow', disposition: 'needs-human' },
      at: '2026-09-15T00:00:00.000Z',
    })
    const [row] = await svc.listOpen(S)
    expect(row).toMatchObject({ kind: 'recovery' })

    const outcome = await svc.answer({
      // biome-ignore lint/style/noNonNullAssertion: asserted open above.
      id: row!.id,
      answer: { kind: 'recovery', choice: 'full-resume' },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })

    expect(outcome).toEqual({ ok: true })
    expect(answeredThroughContract).toEqual([])
    expect(delivered).toHaveLength(1)
  })
})

it('keeps admitted runtime identity on the gateway after the session delivery mode changes', async () => {
  const h = harness({ structured: true, contractRouted: false, nativeMenu: () => ({ ok: true }) })
  await h.svc.onInteractionResolved({
    sessionId: S,
    ev: {
      ev: 'asked',
      interaction: {
        id: 'ask:owned',
        sessionId: S,
        kind: 'question',
        source: 'screen-classifier',
        answerable: 'keystroke-emulated',
        askedAt: '2026-08-14T00:00:00.000Z',
        payload: {
          v: 1,
          questions: [
            {
              question: 'Pick',
              multiSelect: false,
              previewLayout: false,
              options: [{ label: 'One' }],
            },
          ],
        },
      },
    },
  })
  expect(await h.store.get('ask:owned')).toMatchObject({ fingerprint: 'runtime:ask:owned' })
  expect(
    await h.svc.answerChoices({
      sessionId: S,
      interactionId: 'ask:owned',
      choices: [{ optionIndices: [1] }],
      principal: PRINCIPAL,
    }),
  ).toEqual({ ok: true, ordered: true })
  expect(h.answeredThroughContract).toHaveLength(1)
  expect(h.typedAtMenu).toEqual([])
  expect(h.delivered).toEqual([])
})

describe('a driver ask id another session owns (POD-7763)', () => {
  // The live shape: Codex numbered its asks per connection, so session A's
  // permission '0' (2026-10-01) and session B's elicitation '0' (2026-11-30)
  // carried the same id, and the aggregate refused B's as an identity collision.
  const A = asSessionId('ab07c50f-0000-4000-8000-000000000001')
  const B = asSessionId('b6e7506f-0000-4000-8000-000000000002')
  const permission = (sessionId: SessionId) =>
    ({
      ev: 'asked',
      interaction: {
        id: '0',
        sessionId,
        kind: 'permission',
        payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false },
        askedAt: '2026-10-01T00:00:00.000Z',
        source: 'protocol',
        answerable: 'structured',
      },
    }) as const
  const elicitation = (sessionId: SessionId) =>
    ({
      ev: 'asked',
      interaction: {
        id: '0',
        sessionId,
        kind: 'elicitation',
        payload: { v: 1, message: 'Computer Use wants to continue', requestedSchema: {} },
        askedAt: '2026-11-30T09:52:30.000Z',
        source: 'protocol',
        answerable: 'structured',
      },
    }) as const

  it('records the second ask as its own interaction, under a session-scoped id', async () => {
    const { svc, store } = harness()
    await svc.onInteractionResolved({ sessionId: A, ev: permission(A) })
    await expect(
      svc.onInteractionResolved({ sessionId: B, ev: elicitation(B) }),
    ).resolves.toBeUndefined()

    expect(await store.get('0')).toMatchObject({ sessionId: A, kind: 'permission' })
    expect(await store.get(`0@${B}`)).toMatchObject({
      sessionId: B,
      kind: 'elicitation',
      status: 'asked',
      fingerprint: `runtime:0@${B}`,
    })
    expect((await svc.listOpen()).map((row) => row.sessionId).sort()).toEqual([A, B].sort())
  })

  it('is safe to replay, and enriches the scoped row rather than adding another', async () => {
    const { svc } = harness()
    await svc.onInteractionResolved({ sessionId: A, ev: permission(A) })
    await svc.onInteractionResolved({ sessionId: B, ev: elicitation(B) })
    await svc.onInteractionResolved({ sessionId: B, ev: elicitation(B) })
    expect(await svc.listOpen(B)).toHaveLength(1)
  })

  it("retires each session's own row when its driver resolves '0'", async () => {
    const { svc } = harness()
    await svc.onInteractionResolved({ sessionId: A, ev: permission(A) })
    await svc.onInteractionResolved({ sessionId: B, ev: elicitation(B) })
    await svc.onInteractionResolved({
      sessionId: B,
      ev: { ev: 'expired', id: '0', at: '2026-11-30T10:00:00.000Z' },
    })
    expect(await svc.get(`0@${B}`)).toMatchObject({ status: 'expired' })
    expect(await svc.get('0')).toMatchObject({ sessionId: A, status: 'asked' })
  })

  it("answers the scoped row through the driver under the driver's own id", async () => {
    const { svc, answeredThroughContract } = harness({ structured: true })
    await svc.onInteractionResolved({ sessionId: A, ev: permission(A) })
    await svc.onInteractionResolved({ sessionId: B, ev: permission(B) })
    const outcome = await svc.answer({
      id: `0@${B}`,
      answer: { kind: 'permission', decision: 'allow-once' },
      answeredBy: 'human',
      principal: PRINCIPAL,
    })
    expect(outcome).toEqual({ ok: true, ordered: true })
    expect(answeredThroughContract.map((each) => each.interactionId)).toEqual(['0'])
  })

  it('places an ask arriving on the frame path the same way', async () => {
    const { svc, store } = harness()
    await svc.onInteractionResolved({ sessionId: A, ev: permission(A) })
    const { row, inserted } = (await svc.ask({ interaction: { ...permission(B).interaction } }))!
    expect(inserted).toBe(true)
    expect(row).toMatchObject({ id: `0@${B}`, sessionId: B })
    expect(await store.get('0')).toMatchObject({ sessionId: A })
  })
})
