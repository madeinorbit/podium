/**
 * POD-6316 acceptance: the steering tool `reply`, called through the MCP route
 * with the official SDK client and a token from the test issuer, over the real
 * store, issue service, command dispatcher, connection service, interaction
 * aggregate, message delivery service and mail gate (test-support.ts).
 *
 * The session transport is the one fake: `h.pushes` records what delivery typed
 * and the input origin it stamped, and a person's send (`controller`) clears the
 * session's offer there as the inbox's `prepareInboxSend` does.
 */

import {
  type AssistantConnectionId,
  asSessionId,
  type IssueDeckNode,
  type IssueId,
  type SessionMeta,
} from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import type { IssueCaller } from '../issues/command-ctx'
import { senderFromPrincipal } from '../messages/service'
import { bindingPrincipalFor } from '../sessions/command-plane'
import { exportedIdentity } from '../sessions/handoff/attribution'
import { inboxPrincipalFromCommand } from '../sessions/inbox'
import { controlSubjectFromCommand } from '../sessions/session-control-policy'
import { replyMessageId } from './reply-tool'
import {
  assistantMcpHarness,
  expectHostileContained,
  HOSTILE,
  mcpClient,
  TEST_ORIGIN,
} from './test-support'
import { ASSISTANT_TOOLS } from './tools'

/** The ledger's message id form (packages/model ids/brands.ts `MessageId`). */
const MESSAGE_ID = /^msg_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Result = {
  isError?: boolean
  content?: Array<{ type: string; text?: string }>
  structuredContent?: Record<string, any>
}

const OFFER_AT = '2026-11-03T02:00:00Z'

async function setup() {
  const h = await assistantMcpHarness({ tools: ASSISTANT_TOOLS })
  const token = await h.self.mint(h.admin)
  const client = await mcpClient(h.fetch, token, 'legacy')
  const [connection] = await h.connections.listForMember(h.admin)
  if (!connection) throw new Error('the first call made no connection')
  const home = connection.homeIssueId
  const operator: IssueCaller = {
    capability: { role: 'admin', scope: { kind: 'all' }, actorUser: h.admin, onBehalfOf: h.admin },
  }
  /** One issue command as the person (scope 'all'). */
  const op = async (proc: string, input: unknown): Promise<any> =>
    await h.issueCommands.dispatch(operator, 'issues', proc, input)
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> =>
    (await client.callTool({ name, arguments: args })) as Result
  const ok = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = await call(name, args)
    if (result.isError) throw new Error(`${name} failed: ${result.content?.[0]?.text}`)
    return result.structuredContent
  }
  const refused = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await call(name, args)
    expect(result.isError).toBe(true)
    return result.content?.[0]?.text ?? ''
  }
  /** A session on `issueId` in the fleet the deck, `get` and delivery read. */
  const seat = (id: string, issueId: string, patch: Partial<SessionMeta> = {}): SessionMeta => {
    const session: SessionMeta = {
      sessionId: asSessionId(id),
      issueId: issueId as IssueId,
      agentKind: 'claude-code',
      title: id,
      cwd: '/r',
      machineId: h.store.hostMachineId,
      status: 'live',
      controllerId: null,
      geometry: { cols: 80, rows: 24 },
      epoch: 0,
      clientCount: 0,
      createdAt: '2026-11-03T00:00:00Z',
      lastActiveAt: '2026-11-03T00:00:00Z',
      origin: { kind: 'spawn' },
      archived: false,
      ...patch,
    }
    h.fleet.push(session)
    return session
  }
  const fleetSession = (id: string) => h.fleet.find((s) => s.sessionId === id)
  const start = async (instructions = 'Add a dark mode.') => {
    const line = await ok('start_task', { repo: '/r', instructions })
    const id = (await op('get', { id: line.task })).id as string
    return { ...line, id }
  }
  /** The task's node as the person's deck of the home issue draws it. */
  const deckNode = async (id: string): Promise<IssueDeckNode> => {
    const deck = await op('deck', { id: home })
    const flat = (n: IssueDeckNode): IssueDeckNode[] => [n, ...n.children.flatMap(flat)]
    const node = flat(deck.root).find((n) => n.id === id)
    if (!node) throw new Error(`${id} is not on the deck`)
    return node
  }
  const pushesTo = (sessionId: string) => h.pushes.filter((p) => p.sessionId === sessionId)
  /**
   * Every call that reaches Podium with the MEMBER's authority: the mail gate
   * (always under a capability) and issue commands dispatched as a person.
   * The connection's own commands carry a `connection` principal and are not
   * counted.
   */
  const gateCalls = vi.spyOn(h.messageGate, 'dispatch')
  const commandCalls = vi.spyOn(h.issueCommands, 'dispatch')
  const memberCalls = () => [
    ...gateCalls.mock.calls.map(([capability, , proc, input]) => ({
      via: 'mail' as const,
      capability,
      proc,
      input: input as Record<string, unknown>,
    })),
    ...commandCalls.mock.calls
      .filter(([caller]) => caller.principal?.kind === 'user' && caller !== operator)
      .map(([caller, , proc, input]) => ({
        via: 'issues' as const,
        capability: caller.capability,
        proc,
        input: input as Record<string, unknown>,
      })),
  ]
  /** The audit lines of reply calls. */
  const replyAudit = () => h.audit.filter((line) => line.tool === 'reply')
  return {
    ...h,
    client,
    connection,
    home,
    op,
    call,
    ok,
    refused,
    seat,
    fleetSession,
    start,
    deckNode,
    pushesTo,
    memberCalls,
    replyAudit,
  }
}

const OFFER = {
  message: 'Login fix ready to merge.',
  actions: [
    { label: 'Merge', prompt: 'Merge it onto main.' },
    { label: 'Send back', prompt: 'Send it back with this feedback:', input: true },
  ],
  createdAt: OFFER_AT,
}

describe('an offer choice (acceptance 1)', () => {
  it("delivers the action's prompt with the input to the session once, as the person's turn, and clears the offer", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: OFFER })
    const askId = `offer:ses_offer@${OFFER_AT}`
    expect(
      (await h.ok('get_task', { task: task.task })).asks.map((a: { id: string }) => a.id),
    ).toEqual([askId])

    const first = await h.ok('reply', {
      task: task.task,
      choice: { askId, option: 'Send back', input: '  Add tests for the empty password.  ' },
      requestId: 'req-offer',
    })
    expect(first).toMatchObject({ task: task.task, outcome: 'delivered' })
    expect(first.delivered).toMatchObject({ kind: 'offer', askId })

    // Typed once, the web offer bar's composition, stamped as a person's turn.
    expect(h.pushesTo('ses_offer')).toEqual([
      {
        fn: 'queueText',
        sessionId: 'ses_offer',
        text: 'Send it back with this feedback:\n\nAdd tests for the empty password.',
        inputOrigin: 'controller',
      },
    ])
    // The message ledger holds the person's message under the requestId's id.
    const messageId = replyMessageId(h.connection.id, 'req-offer')
    expect(first.delivered.messageId).toBe(messageId)
    const row = await h.store.messages.getMessage(messageId)
    expect(row).toMatchObject({ fromKind: 'operator', toKind: 'session', toId: 'ses_offer' })
    expect(row?.attribution?.actor).toEqual({ kind: 'user', id: h.admin })
    // The person spoke, so the standing offer is gone and so is the ask.
    expect(h.fleetSession('ses_offer')?.offer).toBeUndefined()
    expect((await h.ok('get_task', { task: task.task })).asks).toEqual([])

    // A retry with the same requestId sends nothing more.
    const again = await h.ok('reply', {
      task: task.task,
      choice: { askId, option: 'Send back', input: 'Add tests for the empty password.' },
      requestId: 'req-offer',
    })
    expect(again.outcome).toBe('already-answered')
    expect(h.pushesTo('ses_offer')).toHaveLength(1)
  })

  it("sends a plain action's prompt exactly, picked by number; an input action needs input", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: OFFER })
    const askId = `offer:ses_offer@${OFFER_AT}`
    expect(
      await h.refused('reply', { task: task.task, choice: { askId, option: 'Send back' } }),
    ).toMatch(/takes the person's words/)
    expect(
      await h.refused('reply', { task: task.task, choice: { askId, option: 'Ship it' } }),
    ).toMatch(/no action "Ship it".*1\) "Merge", 2\) "Send back"/)
    expect(h.pushes).toEqual([])
    await h.ok('reply', { task: task.task, choice: { askId, option: '1' } })
    expect(h.pushesTo('ses_offer').map((p) => [p.text, p.inputOrigin])).toEqual([
      ['Merge it onto main.', 'controller'],
    ])
  })
})

describe('a stale offer id (acceptance 9)', () => {
  it('naming an older offer from the same session is refused as stale and delivers nothing', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: { ...OFFER, createdAt: '2026-11-03T03:00:00Z' } })
    const text = await h.refused('reply', {
      task: task.task,
      choice: { askId: `offer:ses_offer@${OFFER_AT}`, option: 'Merge' },
    })
    expect(text).toMatch(/is stale/)
    expect(text).toContain('offer:ses_offer@2026-11-03T03:00:00Z')
    expect(h.pushes).toEqual([])
    expect(h.fleetSession('ses_offer')?.offer).toBeDefined()
  })
})

describe('an interaction choice (acceptance 2)', () => {
  it('answers it once through deliverAnswerToSession; the same askId again is already-answered and types nothing', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_plan', task.id)
    // The agent wrote a plan and stopped for a verdict: a prose ask, which the
    // interaction service hands to deliverAnswerToSession.
    await h.store.interactions.insert({
      id: 'int_plan',
      sessionId: asSessionId('ses_plan'),
      kind: 'plan-approval',
      payload: { v: 1, plan: 'Add a dark mode toggle to settings.', autoAcceptOffered: false },
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-plan',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    const askId = 'interaction:int_plan'
    expect(
      (await h.ok('get_task', { task: task.task })).asks.map((a: { id: string }) => a.id),
    ).toEqual([askId])

    const first = await h.ok('reply', { task: task.task, choice: { askId, option: 'yes' } })
    expect(first).toMatchObject({ outcome: 'delivered', delivered: { kind: 'interaction', askId } })
    expect(h.deliverAnswer).toHaveBeenCalledTimes(1)
    expect(h.deliverAnswer.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'ses_plan',
      answer: 'Approved — go ahead with the plan.',
      textFallback: true,
    })
    // The web's answer path: the verdict reaches the agent once, as Podium's prose.
    expect(h.pushesTo('ses_plan')).toHaveLength(1)
    expect(h.pushesTo('ses_plan')[0]?.text).toContain('Approved — go ahead with the plan.')
    expect((await h.interactions.get('int_plan'))?.status).toBe('answered')
    expect((await h.ok('get_task', { task: task.task })).asks).toEqual([])

    const again = await h.ok('reply', { task: task.task, choice: { askId, option: 'yes' } })
    expect(again).toMatchObject({ outcome: 'already-answered' })
    expect(h.deliverAnswer).toHaveBeenCalledTimes(1)
    expect(h.pushesTo('ses_plan')).toHaveLength(1)
  })

  it("answers a menu question on a driver-bound session through its driver, by the option's label", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_menu', task.id)
    h.driverBound.add('ses_menu')
    await h.store.interactions.insert({
      id: 'int_db',
      sessionId: asSessionId('ses_menu'),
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
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-db',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    const askId = 'interaction:int_db'
    expect(
      (await h.ok('reply', { task: task.task, choice: { askId, option: 'SQLite' } })).outcome,
    ).toBe('delivered')
    expect(h.driverAnswers).toHaveBeenCalledTimes(1)
    expect(h.driverAnswers.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'ses_menu',
      interactionId: 'int_db',
      answer: { kind: 'question', selections: [{ optionIndices: [2] }] },
    })
    expect(
      (await h.ok('reply', { task: task.task, choice: { askId, option: 'SQLite' } })).outcome,
    ).toBe('already-answered')
    expect(h.driverAnswers).toHaveBeenCalledTimes(1)
    expect(h.deliverAnswer).not.toHaveBeenCalled()
  })

  /**
   * AN ASK NOTHING CAN ANSWER (POD-6338). On a session with no bound driver no
   * menu route exists (interactions/service.ts `routeOf`), on either the
   * transcript route or the screen-read one. get_task says so, and reply
   * refuses with the aggregate's own typed reason before the member acts.
   */
  it('shows a menu nothing can answer as answerable:false and refuses a reply to it with the typed reason, no member call', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_menu', task.id)
    const questions = [
      {
        question: 'Trust this folder?',
        multiSelect: false,
        previewLayout: false,
        options: [{ label: 'Yes, proceed' }, { label: 'No, exit' }],
      },
    ]
    // Both menu routes: a CLI-drawn dialog read off the screen, and a
    // transcript-backed AskUserQuestion.
    for (const [id, source] of [
      ['int_screen', 'screen-classifier'],
      ['int_hook', 'hook'],
    ] as const) {
      await h.store.interactions.insert({
        id,
        sessionId: asSessionId('ses_menu'),
        kind: 'question',
        payload: { v: 1, questions },
        source,
        answerable: 'keystroke-emulated',
        fingerprint: `fp-${id}`,
        askedAt: '2026-11-03T02:01:00.000Z',
      })
    }
    const answerable = async () =>
      Object.fromEntries(
        (await h.ok('get_task', { task: task.task })).asks.map(
          (a: { id: string; answerable?: boolean }) => [a.id, a.answerable],
        ),
      )
    expect(await answerable()).toEqual({
      'interaction:int_screen': false,
      'interaction:int_hook': false,
    })
    expect((await h.call('get_task', { task: task.task })).content?.[0]?.text).toContain(
      'not answerable from here',
    )

    const members = vi.spyOn(h.interactions, 'answer')
    const claims = vi.spyOn(h.store.interactions, 'answer')
    for (const askId of ['interaction:int_screen', 'interaction:int_hook']) {
      const text = await h.refused('reply', {
        task: task.task,
        choice: { askId, option: 'Yes, proceed' },
      })
      expect(text).toContain('"not-yet-supported"')
      expect(text).toContain('this session has no bound driver to answer its menu')
    }
    // No member call, no claim, nothing delivered; both asks stay open.
    expect(members).not.toHaveBeenCalled()
    expect(claims).not.toHaveBeenCalled()
    expect(h.driverAnswers).not.toHaveBeenCalled()
    expect(h.deliverAnswer).not.toHaveBeenCalled()
    expect(h.menuAnswers).not.toHaveBeenCalled()
    expect(
      (await h.interactions.listOpen(asSessionId('ses_menu'))).map((r) => r.id).sort(),
    ).toEqual(['int_hook', 'int_screen'])

    // The same predicate, once a driver owns the session's menus.
    h.driverBound.add('ses_menu')
    expect(await answerable()).toEqual({
      'interaction:int_screen': true,
      'interaction:int_hook': true,
    })
  })

  /**
   * A DELEGATED TASK STOPPED AT CLAUDE CODE'S FOLDER-TRUST PROMPT (POD-6346).
   * The terminal driver reads the dialog off the screen and raises it as a
   * question WITHOUT options on purpose (harness claude-code/state.ts,
   * POD-4632): the menu is unnumbered and trust is the person's decision. The
   * row below is what the driver's `askSpecFor` and the runtime ingress store
   * for it. The session is driver-bound, which used to read as answerable
   * although the driver refuses every answer to an option-less prompt.
   */
  it('shows a folder-trust prompt as answerable:false with the reason and the session link; reply refuses it', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_trust', task.id)
    h.driverBound.add('ses_trust')
    await h.store.interactions.insert({
      id: 'ask:t1',
      sessionId: asSessionId('ses_trust'),
      kind: 'question',
      payload: {
        v: 1,
        questions: [
          {
            question: 'Claude Code asks whether you trust this folder',
            multiSelect: false,
            previewLayout: false,
            options: [],
          },
        ],
      },
      source: 'screen-classifier',
      answerable: 'keystroke-emulated',
      fingerprint: 'runtime:ask:t1',
      askedAt: '2026-11-04T02:01:00.000Z',
    })
    const askId = 'interaction:ask:t1'
    const shown = await h.ok('get_task', { task: task.task })
    expect(shown.asks).toHaveLength(1)
    const [ask] = shown.asks
    expect(ask).toMatchObject({
      id: askId,
      kind: 'interaction',
      interactionKind: 'question',
      answerable: false,
    })
    expect(ask.unanswerable.detail).toContain('could not read the options of this prompt')
    expect(ask.unanswerable.detail).toContain('terminal in Podium')
    expect(ask.unanswerable.url).toMatch(/\/sessions\/ses_trust$/)
    const text = (await h.call('get_task', { task: task.task })).content?.[0]?.text
    expect(text).toContain('not answerable from here')
    expect(text).toContain(ask.unanswerable.url)

    const members = vi.spyOn(h.interactions, 'answer')
    const claims = vi.spyOn(h.store.interactions, 'answer')
    const refused = await h.refused('reply', {
      task: task.task,
      choice: { askId, option: 'Yes, I trust this folder' },
    })
    expect(refused).toContain('"not-yet-supported"')
    expect(refused).toContain('could not read the options of this prompt')
    expect(members).not.toHaveBeenCalled()
    expect(claims).not.toHaveBeenCalled()
    expect(h.driverAnswers).not.toHaveBeenCalled()
    expect((await h.interactions.listOpen(asSessionId('ses_trust'))).map((r) => r.id)).toEqual([
      'ask:t1',
    ])
  })

  it("an interaction of a session not on the task is not the task's ask", async () => {
    const h = await setup()
    const task = await h.start()
    const other = await h.start('Something else.')
    h.seat('ses_elsewhere', other.id)
    await h.store.interactions.insert({
      id: 'int_other',
      sessionId: asSessionId('ses_elsewhere'),
      kind: 'question',
      payload: { v: 1, questions: [] },
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-other',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    expect(
      await h.refused('reply', {
        task: task.task,
        choice: { askId: 'interaction:int_other', option: '1' },
      }),
    ).toMatch(/not one of .*'s asks/)
    expect(h.deliverAnswer).not.toHaveBeenCalled()
  })
})

describe('a needs-human choice (acceptance 8)', () => {
  it('is answered once through issues.answerQuestion, and the word leaves needs-you', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_q', task.id)
    await h.op('setNeedsHuman', {
      id: task.id,
      question: 'Ship it on Friday?',
      options: ['Yes', 'No'],
      askedBy: 'ses_q',
    })
    const got = await h.ok('get_task', { task: task.task })
    expect(got.word).toBe('needs-you')
    const ask = got.asks.find((a: { kind: string }) => a.kind === 'needs-human')
    expect(ask.id).toMatch(new RegExp(`^needs-human:${task.id}@`))

    const first = await h.ok('reply', { task: task.task, choice: { askId: ask.id, option: 'Yes' } })
    expect(first.outcome).toBe('delivered')
    // No live menu: the Tray's text fallback, the person's own words.
    expect(h.pushesTo('ses_q').map((p) => [p.text, p.inputOrigin])).toEqual([['Yes', 'controller']])
    expect((await h.op('get', { id: task.id })).needsHuman).toBe(false)
    expect((await h.deckNode(task.id)).word).not.toBe('needs-you')
    expect(first.word).not.toBe('needs-you')

    const again = await h.ok('reply', { task: task.task, choice: { askId: ask.id, option: 'Yes' } })
    expect(again.outcome).toBe('already-answered')
    expect(h.pushesTo('ses_q')).toHaveLength(1)
  })
})

describe('a needs-human question whose asker left the task (POD-6329)', () => {
  /** Task T asks a question from ses_q, then ses_q spins off top-level, outside the home subtree. */
  async function askedThenLeft() {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_q', task.id)
    await h.op('setNeedsHuman', {
      id: task.id,
      question: 'Ship it on Friday?',
      options: ['Yes', 'No'],
      askedBy: 'ses_q',
    })
    const ask = (await h.ok('get_task', { task: task.task })).asks.find(
      (a: { kind: string }) => a.kind === 'needs-human',
    )
    expect(ask.id).toMatch(new RegExp(`^needs-human:${task.id}@`))
    // The legitimate re-home: `podium issue attach --spinoff`, the real attach.
    const spun = await h.op('attachSession', {
      sessionId: 'ses_q',
      newSpinoff: { title: 'Side work' },
      confirmRehome: true,
    })
    expect(spun.parentId ?? null).toBeNull()
    expect(h.fleetSession('ses_q')?.issueId).toBe(spun.id)
    // The question stays on T, still naming ses_q as its asker.
    const stored = await h.op('get', { id: task.id })
    expect(stored).toMatchObject({ needsHuman: true, humanQuestionAskedBy: 'ses_q' })
    // The spin-off is outside the connection's subtree.
    expect(await h.refused('get_task', { task: spun.displayRef })).not.toBe('')
    return { h, task, ask }
  }

  it('is refused with zero member calls and nothing delivered', async () => {
    const { h, task, ask } = await askedThenLeft()
    const refusal = await h.refused('reply', {
      task: task.task,
      choice: { askId: ask.id, option: 'CONTROLLER INPUT OUTSIDE SUBTREE' },
    })
    expect(refusal).toMatch(/no longer on .*Nothing was sent/)
    expect(h.memberCalls()).toEqual([])
    expect(h.deliverAnswer).not.toHaveBeenCalled()
    expect(h.pushes).toEqual([])
    expect((await h.op('get', { id: task.id })).needsHuman).toBe(true)
    expect(h.replyAudit().map((line) => line.result)).toEqual(['refused'])
  })

  it('is no longer listed among the task asks', async () => {
    const { h, task } = await askedThenLeft()
    const got = await h.ok('get_task', { task: task.task })
    expect(got.asks).toEqual([])
  })

  it('answerQuestion bound to the validated asker refuses at apply once the asker has left', async () => {
    const { h, task } = await askedThenLeft()
    const stored = await h.op('get', { id: task.id })
    const bound = {
      id: task.id,
      answer: 'Yes',
      askedBy: 'ses_q',
      askedAt: stored.humanQuestionAskedAt,
    }
    await expect(h.op('answerQuestion', bound)).rejects.toThrow(/no longer on this issue/)
    // A precondition naming another asker or another question is refused too.
    h.fleetSession('ses_q')!.issueId = task.id as IssueId
    await expect(h.op('answerQuestion', { ...bound, askedBy: 'ses_other' })).rejects.toThrow(
      /question changed/,
    )
    await expect(
      h.op('answerQuestion', { ...bound, askedAt: '2020-01-01T00:00:00.000Z' }),
    ).rejects.toThrow(/question changed/)
    expect(h.deliverAnswer).not.toHaveBeenCalled()
    expect(h.pushes).toEqual([])
    // Bound to the question as it stands, with its asker back on the task, it answers.
    expect((await h.op('answerQuestion', bound)).deliveredVia).toBe('text')
    expect(h.pushesTo('ses_q').map((p) => p.text)).toEqual(['Yes'])
  })
})

describe('free text (acceptance 3)', () => {
  it('reaches the working session once under a retried requestId, shows its origin, and clears a standing offer', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_work', task.id, { offer: OFFER })
    const args = { task: task.task, text: 'Use Postgres instead.', requestId: 'req-text' }
    const first = await h.ok('reply', args)
    const second = await h.ok('reply', args)
    expect(first).toMatchObject({ outcome: 'delivered', delivered: { kind: 'text', askId: null } })
    expect(second.delivered.messageId).toBe(first.delivered.messageId)
    expect(first.delivered.messageId).toBe(replyMessageId(h.connection.id, 'req-text'))
    expect(h.pushesTo('ses_work')).toEqual([
      {
        fn: 'queueText',
        sessionId: 'ses_work',
        text: 'Use Postgres instead.\n\n(via ChatGPT)',
        inputOrigin: 'controller',
      },
    ])
    // The person's message to the task's issue, in the ledger once.
    const row = await h.store.messages.getMessage(first.delivered.messageId)
    expect(row).toMatchObject({ fromKind: 'operator', toKind: 'issue', toId: task.id })
    expect(row?.body).toBe('Use Postgres instead.\n\n(via ChatGPT)')
    expect(h.fleetSession('ses_work')?.offer).toBeUndefined()
  })
})

describe('free text with no live session (acceptance 4)', () => {
  it('wakes the parked session through the issue wake', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_parked', task.id, { status: 'hibernated', resumable: true } as Partial<SessionMeta>)
    const out = await h.ok('reply', { task: task.task, text: 'Pick it back up.' })
    expect(out.outcome).toBe('delivered')
    expect(h.pushesTo('ses_parked').map((p) => [p.fn, p.text])).toEqual([
      ['queueText', 'Pick it back up.\n\n(via ChatGPT)'],
    ])
    const row = await h.store.messages.getMessage(out.delivered.messageId)
    expect(row?.lifecycle).toBe('wake')
  })

  it('starts a session through spawn-on-wake when the task has none', async () => {
    const h = await setup()
    const task = await h.start()
    const out = await h.ok('reply', { task: task.task, text: 'Begin with the schema.' })
    expect(out.outcome).toBe('delivered')
    expect(h.wakeSpawns).toHaveLength(1)
    expect(h.wakeSpawns[0]).toMatchObject({ issueId: task.id })
    expect(h.pushesTo('ses_woken1').map((p) => p.text)).toEqual([
      'Begin with the schema.\n\n(via ChatGPT)',
    ])
  })
})

describe('a task in review is steered like any other (POD-6342)', () => {
  it("delivers an offer choice as the person's click: prompt typed as controller, offer cleared", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: OFFER })
    await h.op('update', { id: task.id, patch: { stage: 'review' } })
    const askId = `offer:ses_offer@${OFFER_AT}`
    const out = await h.ok('reply', { task: task.task, choice: { askId, option: 'Merge' } })
    expect(out).toMatchObject({ task: task.task, outcome: 'delivered' })
    expect(out.delivered).toMatchObject({ kind: 'offer', askId })
    expect(h.pushesTo('ses_offer')).toEqual([
      {
        fn: 'queueText',
        sessionId: 'ses_offer',
        text: 'Merge it onto main.',
        inputOrigin: 'controller',
      },
    ])
    expect(h.fleetSession('ses_offer')?.offer).toBeUndefined()
    expect((await h.ok('get_task', { task: task.task })).asks).toEqual([])
  })

  it('treats review as nothing special in the tool description or a text reply', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_work', task.id)
    await h.op('update', { id: task.id, patch: { stage: 'review' } })
    const reply = ASSISTANT_TOOLS.find((t) => t.name === 'reply')
    expect(reply?.description).not.toMatch(/review/i)
    const result = await h.call('reply', { task: task.task, text: 'Rename the flag.' })
    expect(result.isError).toBeFalsy()
    // The status line still shows the stage; the removed send-back note is gone.
    expect(result.content?.[0]?.text ?? '').not.toMatch(/in review|sends it back/i)
    expect(h.pushesTo('ses_work').map((p) => [p.text, p.inputOrigin])).toEqual([
      ['Rename the flag.\n\n(via ChatGPT)', 'controller'],
    ])
  })
})

describe('scope (acceptance 6)', () => {
  it("a task outside the connection's subtree is refused and nothing is sent", async () => {
    const h = await setup()
    const outside = await h.op('create', {
      repoPath: '/r',
      title: 'Not the assistant’s',
      startNow: false,
    })
    h.seat('ses_outside', outside.id, { offer: OFFER })
    expect(await h.refused('reply', { task: outside.displayRef, text: 'Hello.' })).toBeTruthy()
    expect(
      await h.refused('reply', {
        task: outside.displayRef,
        choice: { askId: `offer:ses_outside@${OFFER_AT}`, option: 'Merge' },
      }),
    ).toBeTruthy()
    // The home issue itself is not a task.
    const home = await h.op('get', { id: h.home })
    expect(await h.refused('reply', { task: home.displayRef, text: 'Hello.' })).toMatch(
      /home issue/,
    )
    expect(h.pushes).toEqual([])
  })
})

describe("the connection's repo policy holds for every reply form (POD-6328)", () => {
  /**
   * A task with one standing ask of each kind, then the person narrows the
   * connection so the task's repo is no longer allowed. stop_task is refused by
   * the guard's write path; every reply form must be refused the same way,
   * before anything reaches Podium with the member's authority.
   */
  async function narrowed(repos: readonly string[]) {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: OFFER })
    h.seat('ses_plan', task.id)
    await h.store.interactions.insert({
      id: 'int_plan',
      sessionId: asSessionId('ses_plan'),
      kind: 'plan-approval',
      payload: { v: 1, plan: 'Plan.', autoAcceptOffered: false },
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-plan',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    h.seat('ses_q', task.id)
    await h.op('setNeedsHuman', { id: task.id, question: 'Proceed?', askedBy: 'ses_q' })
    const asks: Array<{ id: string; kind: string }> = (await h.ok('get_task', { task: task.task }))
      .asks
    expect(asks.map((a) => a.kind).sort()).toEqual(['interaction', 'needs-human', 'offer'])
    await h.connections.updateRepos(h.admin, h.connection.id as AssistantConnectionId, repos)
    // The web's answer handler holds no capability; it is the member's path all the same.
    const interactionAnswers = vi.spyOn(h.interactions, 'answer')
    return { h, task, asks, interactionAnswers }
  }

  for (const [policy, repos] of [
    ['the task repo is removed', ['/different-allowed-repo']],
    ['the allowlist is empty', []],
  ] as const) {
    it(`refuses text, offer, interaction and needs-human when ${policy}; nothing is delivered`, async () => {
      const { h, task, asks, interactionAnswers } = await narrowed(repos)
      expect(await h.refused('stop_task', { task: task.task })).toMatch(/may not use/)

      expect(await h.refused('reply', { task: task.task, text: 'Run another command.' })).toMatch(
        /may not use/,
      )
      for (const ask of asks) {
        const option = ask.kind === 'offer' ? 'Merge' : 'yes'
        expect(
          await h.refused('reply', { task: task.task, choice: { askId: ask.id, option } }),
        ).toMatch(/may not use/)
      }

      expect(h.memberCalls()).toEqual([])
      expect(interactionAnswers).not.toHaveBeenCalled()
      expect(h.deliverAnswer).not.toHaveBeenCalled()
      expect(h.pushes).toEqual([])
      expect(h.fleetSession('ses_offer')?.offer).toBeDefined()
      expect((await h.interactions.get('int_plan'))?.status).toBe('asked')
      expect((await h.op('get', { id: task.id })).needsHuman).toBe(true)
      expect(h.replyAudit().map((line) => line.result)).toEqual([
        'refused',
        'refused',
        'refused',
        'refused',
      ])
    })
  }

  it('every form works again once the repo is allowed again', async () => {
    const { h, task, asks } = await narrowed([])
    await h.connections.updateRepos(h.admin, h.connection.id as AssistantConnectionId, ['/r'])
    for (const ask of asks) {
      const option = ask.kind === 'offer' ? 'Merge' : 'yes'
      const sent = await h.ok('reply', { task: task.task, choice: { askId: ask.id, option } })
      expect(sent.outcome).toBe('delivered')
    }
    expect((await h.ok('reply', { task: task.task, text: 'Also add tests.' })).outcome).toBe(
      'delivered',
    )
  })
})

describe('a send queued for a busy session is re-checked when it is typed (POD-6337)', () => {
  /**
   * The task's working session is busy, so an offer choice (to that session)
   * and free text (to the task) both wait for its next turn. `change` runs
   * between the reply and that turn.
   */
  async function queuedThen(change: (h: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_busy', task.id, { offer: OFFER })
    h.busy.add('ses_busy')
    const askId = `offer:ses_busy@${OFFER_AT}`
    const choice = await h.ok('reply', {
      task: task.task,
      choice: { askId, option: 'Merge' },
      requestId: 'req-choice',
    })
    const text = await h.ok('reply', {
      task: task.task,
      text: 'Use Postgres instead.',
      requestId: 'req-text',
    })
    const ids = [choice.delivered.messageId, text.delivered.messageId] as string[]
    // Both wait: nothing typed yet, each held for the session's next turn.
    expect(h.pushes).toEqual([])
    expect(h.waiting.map((row) => row.messageId)).toEqual(ids)
    expect(choice.delivered.disposition).toBe('queued')
    expect(text.delivered.disposition).toBe('queued')
    await change(h)
    await h.nextTurn('ses_busy')
    const rows = await Promise.all(ids.map(async (id) => await h.store.messages.getMessage(id)))
    const deadLetters = (
      await h.store.events.listEventsSince(0, { kinds: ['message.dead_letter'] })
    ).filter((e) => ids.includes(e.subject as string))
    return { h, task, ids, rows, deadLetters }
  }

  it('names the connection on the row and keeps the attribution the person’s', async () => {
    const { h, rows } = await queuedThen(async () => {})
    for (const row of rows) {
      expect(row).toMatchObject({
        fromKind: 'operator',
        delegationRef: `connection:${h.connection.id}`,
      })
      expect(row?.attribution).toEqual({
        actor: { kind: 'user', id: h.admin },
        onBehalfOf: h.admin,
      })
    }
  })

  it('a revoke before the next turn: neither is typed, each is refused (acceptance 1)', async () => {
    const { h, ids, rows, deadLetters } = await queuedThen(async (h) => {
      await h.connections.revoke(h.admin, h.connection.id as AssistantConnectionId)
    })
    expect(h.pushes).toEqual([])
    expect(rows.map((row) => row?.deliveryStatus)).toEqual(['failed', 'failed'])
    expect(deadLetters.map((e) => e.subject)).toEqual(ids)
    for (const e of deadLetters) {
      expect((e.payload as { reason: string }).reason).toMatch(
        /^refused: the assistant may no longer send this\. .*revoked/,
      )
    }
  })

  for (const [policy, repos] of [
    ['the task repo is removed', ['/different-allowed-repo']],
    ['the allowlist is emptied', []],
  ] as const) {
    it(`${policy} before the next turn: neither is typed, each is refused (acceptance 2)`, async () => {
      const { h, ids, rows, deadLetters } = await queuedThen(async (h) => {
        await h.connections.updateRepos(h.admin, h.connection.id as AssistantConnectionId, repos)
      })
      expect(h.pushes).toEqual([])
      expect(rows.map((row) => row?.deliveryStatus)).toEqual(['failed', 'failed'])
      expect(deadLetters.map((e) => e.subject)).toEqual(ids)
      for (const e of deadLetters) {
        expect((e.payload as { reason: string }).reason).toMatch(
          /^refused: the assistant may no longer send this\. .*may not use/,
        )
      }
    })
  }

  it('an offer choice whose session left the task before the next turn is refused', async () => {
    const { h, rows } = await queuedThen(async (h) => {
      const elsewhere = (
        await h.op('create', { title: 'Elsewhere', repoPath: '/r', startNow: false })
      ).id as string
      const at = h.fleet.findIndex((s) => s.sessionId === 'ses_busy')
      h.fleet[at] = { ...h.fleet[at], issueId: elsewhere as IssueId } as SessionMeta
    })
    // The offer choice addressed the session, which is no longer on any of the
    // assistant's tasks: refused at apply, never typed.
    expect(h.pushes.map((p) => p.text)).not.toContain('Merge it onto main.')
    expect(rows[0]?.deliveryStatus).toBe('failed')
  })

  it('with no change in between, both are typed in order as the person’s turn (acceptance 3)', async () => {
    const { h, ids, rows, deadLetters } = await queuedThen(async () => {})
    expect(h.pushesTo('ses_busy')).toEqual([
      {
        fn: 'queueText',
        sessionId: 'ses_busy',
        text: 'Merge it onto main.',
        inputOrigin: 'controller',
      },
      {
        fn: 'queueText',
        sessionId: 'ses_busy',
        text: 'Use Postgres instead.\n\n(via ChatGPT)',
        inputOrigin: 'controller',
      },
    ])
    expect(rows.map((row) => row?.deliveryStatus)).toEqual(['confirmed', 'confirmed'])
    expect(deadLetters).toEqual([])
    // The person spoke, so the standing offer cleared when the send was admitted.
    expect(h.fleetSession('ses_busy')?.offer).toBeUndefined()
    expect(ids).toHaveLength(2)
  })

  it("the person's own send carries no connection and is typed after a revoke (acceptance 4)", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_busy', task.id)
    h.busy.add('ses_busy')
    const sent = (await h.messageGate.dispatch(
      { role: 'admin', scope: { kind: 'all' }, actorUser: h.admin, onBehalfOf: h.admin },
      false,
      'send',
      { to: 'ses_busy', body: 'Rename the flag.', urgency: 'next-turn' },
      'relay',
    )) as { id: string; disposition: string }
    expect(sent.disposition).toBe('queued')
    const row = await h.store.messages.getMessage(sent.id)
    expect(row).toMatchObject({ fromKind: 'operator', delegationRef: null })
    await h.connections.revoke(h.admin, h.connection.id as AssistantConnectionId)
    await h.nextTurn('ses_busy')
    expect(h.pushesTo('ses_busy').map((p) => [p.text, p.inputOrigin])).toEqual([
      ['Rename the flag.', 'controller'],
    ])
    expect((await h.store.messages.getMessage(sent.id))?.deliveryStatus).toBe('confirmed')
  })

  it('only a person’s own call can name a connection', async () => {
    const h = await setup()
    const task = await h.start()
    await expect(
      h.messageGate.dispatch(
        {
          role: 'worker',
          scope: { kind: 'subtree', rootId: task.id as IssueId },
          actorSessionId: asSessionId('ses_agent'),
          onBehalfOf: h.admin,
        },
        false,
        'send',
        { to: task.id, body: 'x' },
        'relay',
        { viaConnection: h.connection.id as AssistantConnectionId },
      ),
    ).rejects.toThrow(/only a person/)
  })
})

describe('ask ids are never trusted (condition 1)', () => {
  it('an offer, interaction or question of ANOTHER task the member owns is refused and nothing is delivered', async () => {
    const h = await setup()
    const task = await h.start()
    const other = await h.start('Another task of the same person.')
    h.seat('ses_other', other.id, {
      offer: OFFER,
      agentState: undefined,
    })
    await h.store.interactions.insert({
      id: 'int_other_plan',
      sessionId: asSessionId('ses_other'),
      kind: 'plan-approval',
      payload: { v: 1, plan: 'Something.', autoAcceptOffered: false },
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-other-plan',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    await h.op('setNeedsHuman', { id: other.id, question: 'Go?', askedBy: 'ses_other' })
    const otherAsks: Array<{ id: string }> = (await h.ok('get_task', { task: other.task })).asks
    expect(otherAsks.map((a) => a.id.split(':')[0]).sort()).toEqual([
      'interaction',
      'needs-human',
      'offer',
    ])
    // Each of the other task's own ask ids, aimed at this task.
    for (const ask of otherAsks) {
      const option = ask.id.startsWith('offer:') ? 'Merge' : 'yes'
      expect(
        await h.refused('reply', { task: task.task, choice: { askId: ask.id, option } }),
      ).toMatch(/is not one of .*'s asks\. Nothing was sent/)
    }
    expect(h.pushes).toEqual([])
    expect(h.memberCalls()).toEqual([])
    expect(h.deliverAnswer).not.toHaveBeenCalled()
    expect(h.fleetSession('ses_other')?.offer).toBeDefined()
    expect((await h.interactions.get('int_other_plan'))?.status).toBe('asked')
    expect((await h.op('get', { id: other.id })).needsHuman).toBe(true)
  })
})

describe("the member's authority (condition 2)", () => {
  it('reaches Podium only through the three operations, on the admitted task and its seats', async () => {
    const h = await setup()
    const task = await h.start()
    const outside = await h.op('create', { repoPath: '/r', title: 'Outside', startNow: false })
    h.seat('ses_offer', task.id, { offer: OFFER })
    h.seat('ses_plan', task.id)
    await h.store.interactions.insert({
      id: 'int_plan',
      sessionId: asSessionId('ses_plan'),
      kind: 'plan-approval',
      payload: { v: 1, plan: 'Plan.', autoAcceptOffered: false },
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-plan',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    h.seat('ses_q', task.id)
    await h.op('setNeedsHuman', { id: task.id, question: 'Ship?', askedBy: 'ses_q' })
    const asks: Array<{ id: string; kind: string }> = (await h.ok('get_task', { task: task.task }))
      .asks

    // Refusals first: none of them may reach Podium as the member.
    await h.refused('reply', { task: outside.displayRef, text: 'Hello.' })
    await h.refused('reply', {
      task: task.task,
      choice: { askId: 'offer:ses_offer@2020-01-01T00:00:00Z', option: 'Merge' },
    })
    await h.refused('reply', {
      task: task.task,
      choice: { askId: `offer:ses_offer@${OFFER_AT}`, option: 'Nope' },
    })
    await h.refused('reply', {
      task: task.task,
      choice: { askId: 'offer:ses_nobody@x', option: '1' },
    })
    await h.refused('reply', { task: task.task, choice: { askId: 'bogus', option: '1' } })
    expect(h.memberCalls()).toEqual([])

    // Then one of each operation.
    for (const ask of asks) {
      await h.ok('reply', {
        task: task.task,
        choice: { askId: ask.id, option: ask.kind === 'offer' ? 'Merge' : 'yes' },
      })
    }
    await h.ok('reply', { task: task.task, text: 'Also add tests.' })

    const resolved = await h.connections.resolvePrincipal(h.connection.id as AssistantConnectionId)
    if (!resolved.ok) throw new Error(resolved.message)
    const member = resolved.principal.memberCapability
    const calls = h.memberCalls()
    // The offer and the text through the mail gate; the needs-human answer
    // through issues.answerQuestion (whose text fallback is that command's own
    // send). The interaction is answered by the web's own handler, which holds
    // no capability at all.
    expect(calls.map((c) => `${c.via}:${c.proc}`).sort()).toEqual([
      'issues:answerQuestion',
      'mail:send',
      'mail:send',
    ])
    for (const call of calls) expect(call.capability).toEqual(member)
    const targets = calls.map((c) => (c.via === 'mail' ? c.input.to : c.input.id)).sort()
    expect(targets).toEqual(['ses_offer', task.id, task.id].sort())
  })
})

describe('the requestId is scoped by connection (condition 4)', () => {
  it('hashes (connection, requestId) into the ledger id form', () => {
    const a = replyMessageId('acn_a', 'same')
    expect(a).toMatch(MESSAGE_ID)
    expect(replyMessageId('acn_a', 'same')).toBe(a)
    expect(replyMessageId('acn_b', 'same')).not.toBe(a)
    expect(replyMessageId('acn_a', 'other')).not.toBe(a)
  })

  it('two connections of one person sending under the same requestId are two messages', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_a', task.id)
    // A second assistant (another OAuth client) for the same person.
    const token = await h.self.mint(h.admin, {
      claims: { client_id: 'https://claude.ai/oauth/client.json', client_name: 'Claude' },
    })
    const second = await mcpClient(h.fetch, token, 'legacy')
    const line = (await second.callTool({
      name: 'start_task',
      arguments: { repo: '/r', instructions: 'Second assistant task.' },
    })) as Result
    const otherTask = line.structuredContent?.task as string
    const otherId = (await h.op('get', { id: otherTask })).id as string
    h.seat('ses_b', otherId)

    const first = await h.ok('reply', { task: task.task, text: 'One.', requestId: 'same' })
    const otherReply = (await second.callTool({
      name: 'reply',
      arguments: { task: otherTask, text: 'Two.', requestId: 'same' },
    })) as Result
    expect(otherReply.isError).toBeFalsy()
    expect(otherReply.structuredContent?.delivered.messageId).not.toBe(first.delivered.messageId)
    expect(h.pushesTo('ses_a').map((p) => p.text)).toEqual(['One.\n\n(via ChatGPT)'])
    expect(h.pushesTo('ses_b').map((p) => p.text)).toEqual(['Two.\n\n(via Claude)'])
  })
})

describe('the audit line (condition 5)', () => {
  it('records connection, tool, task, ask id and result for every reply', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: OFFER })
    const askId = `offer:ses_offer@${OFFER_AT}`
    await h.ok('reply', { task: task.task, choice: { askId, option: 'Merge' } })
    await h.ok('reply', { task: task.task, choice: { askId, option: 'Merge' } })
    await h.refused('reply', { task: task.task, choice: { askId: 'offer:bogus', option: '1' } })
    await h.ok('reply', { task: task.task, text: 'Hi.' })
    const outside = await h.op('create', { repoPath: '/r', title: 'Outside', startNow: false })
    await h.refused('reply', { task: outside.displayRef, text: 'Hi.' })

    const base = { connection: h.connection.id, tool: 'reply', member: h.admin }
    expect(h.replyAudit()).toEqual([
      expect.objectContaining({
        ...base,
        task: task.id,
        ask: askId,
        result: 'delivered',
        outcome: 'ok',
      }),
      expect.objectContaining({
        ...base,
        task: task.id,
        ask: askId,
        result: 'already-answered',
        outcome: 'ok',
      }),
      expect.objectContaining({
        ...base,
        task: task.id,
        ask: 'offer:bogus',
        result: 'refused',
        outcome: 'tool-error',
      }),
      expect.objectContaining({ ...base, task: task.id, result: 'delivered', outcome: 'ok' }),
      expect.objectContaining({
        ...base,
        task: outside.displayRef,
        result: 'refused',
        outcome: 'tool-error',
      }),
    ])
    // Free text names no ask.
    expect(h.replyAudit()[3]?.ask).toBeUndefined()
  })
})

describe('the session plane still refuses a connection outright', () => {
  it('inbox queueing, session control, spawn binding and handoff throw; its own mail stays agent mail', async () => {
    const h = await setup()
    const resolved = await h.connections.resolvePrincipal(h.connection.id as AssistantConnectionId)
    if (!resolved.ok) throw new Error(resolved.message)
    const principal = resolved.principal
    expect(() => inboxPrincipalFromCommand(principal)).toThrow(/cannot queue session input/)
    expect(() => controlSubjectFromCommand(principal)).toThrow(/cannot control a session/)
    expect(() => bindingPrincipalFor(principal)).toThrow(/cannot spawn a session/)
    expect(() => exportedIdentity({ principal } as never)).toThrow(/cannot hand off/)
    // Mail a connection sends itself is an agent's, which never consumes an offer.
    expect(senderFromPrincipal(principal).kind).toBe('agent')
    // And the mail gate does not take a connection's capability as a person's.
    await expect(
      h.messageGate.dispatch(principal.capability, false, 'send', {
        to: h.home,
        body: 'hi',
      }),
    ).rejects.toThrow()
  })
})

/**
 * POD-6342: work an assistant delegated lands like any other Podium work. The
 * agent seated on a delegated task (or on a sub-issue it filed under one) runs
 * `issues.action` merge and pr exactly as the agent of an ordinary issue does.
 */
describe('delegated work lands like any other (POD-6342)', () => {
  async function landable() {
    const h = await setup()
    // The parent-branch checkout is on `main`, so a merge runs.
    h.repoOp.mockImplementation(async (op: string) => ({
      ok: true,
      output: op === 'status' ? '## main...origin/main' : '',
    }))
    /** An agent session seated on `issueId`, as the relay authenticates it. */
    const agentOn = (issueId: string): IssueCaller => ({
      capability: {
        role: 'worker',
        scope: { kind: 'subtree', rootId: issueId as IssueId },
        actorSessionId: asSessionId(`ses_agent_${issueId}`),
        onBehalfOf: h.admin,
      },
    })
    const startedIssue = async (title: string, parentId?: string) => {
      const created = await h.op('create', {
        repoPath: '/r',
        title,
        startNow: false,
        ...(parentId ? { parentId } : {}),
      })
      await h.svc.gitWorkflow.start(created.id)
      return created.id as string
    }
    /** What the agent's `pr` then `merge` ran, and what the issue became. */
    const landAsAgent = async (id: string) => {
      h.repoOp.mockClear()
      const pr = (await h.issueCommands.dispatch(agentOn(id), 'issues', 'action', {
        id,
        kind: 'pr',
      })) as { ok: boolean }
      const merged = (await h.issueCommands.dispatch(agentOn(id), 'issues', 'action', {
        id,
        kind: 'merge',
      })) as { ok: boolean; issue: { stage: string; landedAt?: string } }
      return {
        ok: [pr.ok, merged.ok],
        ops: h.repoOp.mock.calls.map(([op]) => op),
        stage: merged.issue.stage,
        landed: merged.issue.landedAt !== undefined,
      }
    }
    return { h, startedIssue, landAsAgent }
  }

  it('an agent on a delegated task and on its sub-issue lands exactly as on an ordinary issue', async () => {
    const { h, startedIssue, landAsAgent } = await landable()
    const ordinary = await landAsAgent(await startedIssue('Fix the footer'))
    expect(ordinary).toEqual({
      ok: [true, true],
      ops: ['prCreate', 'rebase', 'status', 'revParseVerify', 'mergeFfOnly'],
      stage: 'done',
      landed: true,
    })
    const task = await h.start()
    const child = await startedIssue('Split out the CSS', task.id)
    expect(await landAsAgent(child)).toEqual(ordinary)
    expect(await landAsAgent(task.id)).toEqual(ordinary)
  })

  it('an agent lands a task whose connection the person revoked, as any other', async () => {
    const { h, landAsAgent } = await landable()
    const task = await h.start()
    await h.connections.revoke(h.admin, h.connection.id as AssistantConnectionId)
    const landed = await landAsAgent(task.id)
    expect(landed.ok).toEqual([true, true])
    expect(landed.ops).toContain('mergeFfOnly')
    expect(landed.stage).toBe('done')
  })
})

describe('untrusted text stays on its marked line in reply (POD-6334)', () => {
  const HOSTILE_OFFER = {
    message: HOSTILE,
    actions: [
      { label: HOSTILE, prompt: 'Merge it onto main.' },
      { label: `${HOSTILE} (input)`, prompt: 'Send it back with this feedback:', input: true },
    ],
    createdAt: OFFER_AT,
  }
  const askId = `offer:ses_offer@${OFFER_AT}`

  it("an offer label cannot start a line in reply's refusals", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: HOSTILE_OFFER })
    // No such action: the refusal lists every label, and echoes the option.
    expectHostileContained(
      await h.refused('reply', { task: task.task, choice: { askId, option: HOSTILE.slice(1) } }),
      { shown: true },
    )
    // The input action without input, and the plain one with input.
    expectHostileContained(
      await h.refused('reply', { task: task.task, choice: { askId, option: '2' } }),
      { shown: true },
    )
    expectHostileContained(
      await h.refused('reply', { task: task.task, choice: { askId, option: '1', input: 'x' } }),
      { shown: true },
    )
    // A hostile ask id is echoed quoted too.
    expectHostileContained(
      await h.refused('reply', {
        task: task.task,
        choice: { askId: `offer:${HOSTILE}@${OFFER_AT}`, option: '1' },
      }),
      { shown: true },
    )
    expect(h.pushes).toEqual([])
  })

  it("an offer label cannot start a line in reply's success text", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, { offer: HOSTILE_OFFER })
    const result = await h.call('reply', { task: task.task, choice: { askId, option: '1' } })
    expect(result.isError).toBeFalsy()
    expectHostileContained(result.content?.[0]?.text ?? '', { shown: true })
    expect(h.pushesTo('ses_offer').map((p) => p.text)).toEqual(['Merge it onto main.'])
  })

  it("an interaction answer's text cannot start a line in reply's output", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_plan', task.id)
    await h.store.interactions.insert({
      id: 'int_plan',
      sessionId: asSessionId('ses_plan'),
      kind: 'plan-approval',
      payload: { v: 1, plan: HOSTILE, autoAcceptOffered: false },
      source: 'hook',
      answerable: 'keystroke-emulated',
      fingerprint: 'fp-plan',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    const result = await h.call('reply', {
      task: task.task,
      choice: { askId: 'interaction:int_plan', option: HOSTILE },
    })
    expectHostileContained(result.content?.[0]?.text ?? '', { shown: true })
  })

  it("a needs-human answer's text cannot start a line in reply's output", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_q', task.id)
    await h.op('setNeedsHuman', {
      id: task.id,
      question: HOSTILE,
      options: [HOSTILE],
      askedBy: 'ses_q',
    })
    const ask = (await h.ok('get_task', { task: task.task })).asks.find(
      (a: { kind: string }) => a.kind === 'needs-human',
    )
    const result = await h.call('reply', {
      task: task.task,
      choice: { askId: ask.id, option: HOSTILE },
    })
    expect(result.structuredContent?.outcome).toBe('delivered')
    expectHostileContained(result.content?.[0]?.text ?? '', { shown: true })
  })
})
