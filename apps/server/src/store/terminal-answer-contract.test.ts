import { asThreadId, firstAdminMemberId } from '@podium/model'
import type { AgentObservation } from '@podium/protocol'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { createTerminalRuntime, type TerminalHostPorts } from '../../../daemon/src/runtime/host'
import { SessionRegistry as DaemonSessionRegistry } from '../../../daemon/src/session/registry.js'
import { driverSlotsOver } from '../../../daemon/src/session/driver-slots.js'
import { terminalProfileFor } from '../../../daemon/src/runtime/registry'
import { runtimeHandlers } from '../../../daemon/src/runtime/handlers'
import type { DaemonContext } from '../../../daemon/src/control/context'
import { userCommandPrincipal } from '../command-principal'
import { sessionCommandCtx } from '../modules/sessions/command-ctx'
import { dispatchSessionCommand } from '../modules/sessions/command-plane'
import { inboxPrincipalFromCommand } from '../modules/sessions/inbox'
import { buildSuperagentTools } from '../modules/superagent/tools'
import { deliverAnswerToSession } from '../modules/superagent/answer-delivery'
import { SessionRegistry } from '../relay'
import { openTestStore } from '../test-support/open-test-store'

describe('production terminal answer identity', () => {
  it('observes, admits, persists and answers the driver ID through the public command and RPC', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const writes: string[] = []
    const frames: DaemonMessage[] = []
    let ingress = Promise.resolve()
    const send = (msg: DaemonMessage): void => {
      frames.push(msg)
      ingress = ingress.then(() => registry.gateway.routeDaemonFrame(store.hostMachineId, msg))
    }
    const transport = {
      live: true,
      // POD-4785 (c9283ef14): the terminal is handed at bind, never looked up
      // via host.bridge. The driver answers only when the registration carries
      // a live transport; the old bridge stub is ignored by the new port.
      writeBase64: (dataBase64: string) => writes.push(Buffer.from(dataBase64, 'base64').toString('utf8')),
    }
    const host = {
      send, now: () => Date.now(),
      trackedState: () => undefined, draftSyncing: () => false,
      readHistory: async () => ({ items: [], hasMore: false }),
      setTimer: (fn: () => void, delay: number) => setTimeout(fn, delay),
      clearTimer: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
    } as unknown as TerminalHostPorts
    const runtime = createTerminalRuntime(host, undefined, driverSlotsOver(new DaemonSessionRegistry()))
    const daemon = { agentRuntime: runtime, send } as unknown as DaemonContext
    try {
      await store.machines.upsertMachine({ id: store.hostMachineId, name: 'Host', hostname: 'test',
        tokenHash: 'test', ownerUserId: firstAdminMemberId(), assignment: { server: true, agentExecution: true } })
      await registry.gateway.attachDaemon(store.hostMachineId, (msg) => {
        if (msg.type === 'runtimeAnswerRequest') runtimeHandlers.runtimeAnswerRequest(daemon, msg)
      })
      const { sessionId } = await registry.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/project' })
      const profile = terminalProfileFor('claude-code')!
      await registry.gateway.routeDaemonFrame(store.hostMachineId, { type: 'bind', sessionId,
        cmd: 'claude', cwd: '/project', agentKind: 'claude-code', geometry: { cols: 80, rows: 24 },
        driverId: profile.driverId })
      const handle = runtime.register({ sessionId, agentKind: 'claude-code', cwd: '/project', resume: null, terminal: transport }, profile)
      const observation = (transitionId: string, preview = true): AgentObservation => ({
        podiumSessionId: sessionId, provider: 'claude-code', providerSessionId: 'native',
        bindingVersion: 1, providerTurnId: null, providerPromptId: null, observerGeneration: 1,
        providerCursor: { segmentId: 'terminal-answer', components: { seq: frames.length + 1 } },
        providerAt: new Date().toISOString(), receivedAt: new Date().toISOString(), sourceEventKind: 'test-observation',
        transitionKind: 'needs_user', provenance: 'live', inputOrigin: 'human', turnEpoch: 1,
        priorPhase: 'working', nextPhase: 'needs_user', transitionId,
        state: { phase: 'needs_user', since: new Date().toISOString(), nativeSubagentCount: 0,
          need: { kind: 'question', summary: 'Pick', interview: { questions: [
            { question: 'Pick', options: [{ label: 'One', ...(preview ? { preview: 'One preview' } : {}) }, { label: 'Two' }] },
          ] } } },
      })
      const observe = async (id: string) => {
        runtime.observe({ type: 'agentObservation', observation: observation(id) })
        await ingress
        await registry.modules.sessions.runtimeEventGate.replayBoardProjection()
      }
      await observe('first')
      const first = (await handle.interactions())[0]!
      const open = await registry.modules.interactions.listOpen(sessionId)
      expect(open).toHaveLength(1)
      expect(open[0]).toMatchObject({ id: first.id, answerable: 'keystroke-emulated', source: first.source })
      const askFrame = frames.find((f) => f.type === 'runtimeEvent' && f.event.t === 'interaction' && f.event.ev.ev === 'asked')!
      await registry.gateway.routeDaemonFrame(store.hostMachineId, askFrame)
      expect(await registry.modules.interactions.listOpen(sessionId)).toHaveLength(1)
      const principal = userCommandPrincipal(firstAdminMemberId(), 'admin')
      const ctx = await sessionCommandCtx(registry.modules, principal.capability)
      expect(await dispatchSessionCommand(ctx, 'answerAskUserQuestion', {
        sessionId, interactionId: first.id, choices: [{ optionIndices: [1], previewLayout: true }],
      })).toEqual({ ok: true })
      await ingress
      expect(writes).toEqual(['1', '\r'])
      expect(await registry.modules.interactions.listOpen(sessionId)).toEqual([])
      const settled = (await registry.modules.interactions.listForSession(sessionId)).find((row) => row.id === first.id)
      expect(settled).toMatchObject({ status: 'answered', deliveredVia: 'menu', answeredBy: 'human' })
      // The same answer again (POD-6325): already-answered, and the menu gets
      // no second set of keys.
      expect(await dispatchSessionCommand(ctx, 'answerAskUserQuestion', {
        sessionId, interactionId: first.id, choices: [{ optionIndices: [1], previewLayout: true }],
      })).toMatchObject({ ok: false, reason: 'already-answered' })
      expect(await registry.modules.interactions.answer({ id: first.id, text: 'One',
        principal: inboxPrincipalFromCommand(principal), answeredBy: 'human' }))
        .toMatchObject({ ok: false, reason: 'already-answered' })
      await ingress
      expect(writes).toEqual(['1', '\r'])
      expect(frames.some((f) => f.type === 'runtimeEvent' && f.event.t === 'interaction' && f.event.ev.ev === 'answered' && f.event.ev.id === first.id && f.event.ev.answeredBy === 'human')).toBe(true)

      await observe('second')
      const second = (await handle.interactions())[0]!
      await observe('third')
      expect(await registry.modules.interactions.listOpen(sessionId)).toHaveLength(1)
      expect(await dispatchSessionCommand(ctx, 'answerAskUserQuestion', {
        sessionId, interactionId: second.id, choices: [{ optionIndices: [2] }],
      })).toMatchObject({ ok: false })
      expect(await dispatchSessionCommand(ctx, 'answerAskUserQuestion', {
        sessionId, choices: [{ optionIndices: [2] }],
      })).toMatchObject({ ok: false })
      expect(writes).toEqual(['1', '\r'])
      // The shared superagent/relay helper captures the same aggregate identity.
      const result = await deliverAnswerToSession({
        getSession: (id) => registry.modules.sessions.sessionById(id),
        sessions: registry.modules.sessions,
        messages: registry.modules.messages,
        rpc: { readTranscript: async () => { throw new Error('must read the authoritative row') } },
      }, { sessionId, answer: 'Two', principal: inboxPrincipalFromCommand(principal) })
      expect(result).toMatchObject({ ok: true, via: 'menu' })
      expect(writes).toEqual(['1', '\r', '2', '\r'])
      host.readHistory = async () => ({ items: [{ id: 'tool-ask', role: 'tool', toolName: 'AskUserQuestion',
        ts: new Date().toISOString(), text: '', toolInputJson: JSON.stringify({ questions: [
          { question: 'Pick', multiSelect: true, options: [{ label: 'One' }, { label: 'Two' }] },
        ] }) }], hasMore: false })
      const enrichedObservation = observation('enriched')
      enrichedObservation.state.need = { kind: 'question', summary: 'Pick' }
      runtime.observe({ type: 'agentObservation', observation: enrichedObservation })
      await Promise.resolve()
      await ingress
      await registry.modules.sessions.runtimeEventGate.replayBoardProjection()
      const enriched = (await handle.interactions())[0]!
      expect(enriched).toMatchObject({ kind: 'question', payload: { questions: [{ multiSelect: true }] } })
      expect(await registry.modules.interactions.listOpen(sessionId)).toMatchObject([
        { id: enriched.id, payload: enriched.payload },
      ])
      expect(await dispatchSessionCommand(ctx, 'answerAskUserQuestion', {
        sessionId, interactionId: enriched.id, choices: [{ optionIndices: [1, 2], multiSelect: true }],
      })).toEqual({ ok: true })
      expect(writes.slice(-4)).toEqual(['1', '2', '\t', '\r'])
      await observe('skip')
      const skipped = (await handle.interactions())[0]!
      expect(await dispatchSessionCommand(ctx, 'answerAskUserQuestion', { sessionId, interactionId: skipped.id, skip: true })).toEqual({ ok: true })
      expect(writes.at(-1)).toBe('\x1b')
      // The older matching transcript is multi-select; it must not overwrite
      // a replacement menu whose current observation says preview layout.
      await observe('notes')
      const notes = (await handle.interactions())[0]!
      expect(await dispatchSessionCommand(ctx, 'answerAskUserQuestion', {
        sessionId, interactionId: notes.id, choices: [{ freeText: 'Custom note', otherIndex: 3, previewLayout: true }],
      })).toEqual({ ok: true })
      expect(writes.slice(-3)).toEqual(['n', 'Custom note', '\r'])
      await observe('tool')
      const threadId = asThreadId('answer-contract-tool')
      await store.superagent.upsertSuperagentThread({ id: threadId, ownerUserId: firstAdminMemberId(), kind: 'global' })
      await store.superagent.updateSuperagentThreadBinding(threadId, { podiumSessionId: sessionId })
      const tools = await buildSuperagentTools({ modules: registry.modules, store, repos: { list: async () => [] }, waitPollMs: 5 }, '', threadId, { issueBelt: false })
      const tool = tools.find((tool) => tool.spec.name === 'answer_question')!
      const toolResult = await tool.run({ sessionId, answer: 'One' })
      expect(JSON.parse(toolResult)).toMatchObject({ answered: true })
      expect(writes.slice(-2)).toEqual(['1', '\r'])
      expect(frames.some((f) => f.type === 'runtimeEvent' && f.event.t === 'interaction' && f.event.ev.ev === 'answered' && f.event.ev.answeredBy === 'superagent')).toBe(true)


    } finally {
      runtime.dispose()
      await ingress
      await registry.dispose()
      await store.close()
    }
  })

  /**
   * A MENU ON A SESSION WITH NO BOUND DRIVER (POD-6325).
   *
   * The ask comes from the producer that makes it in production — the state
   * shadow of a `needs_user` question, hook-sourced so it carries a transcript
   * card — on a session whose bind named no driver. Since POD-4279 nothing on
   * the server types at a menu, and the inbox's only answer route is this
   * aggregate again, so the answer must be refused BEFORE the row is claimed:
   * the claim used to drop the row out of `listOpen`, and the delivery step
   * then failed on its own claim ("no authoritative pending question").
   */
  it('refuses a menu answer on a driverless session before the claim, and a retry types nothing', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const frames: ControlMessage[] = []
    const askItem = { id: 'tool-ask', role: 'tool' as const, toolName: 'AskUserQuestion', ts: new Date().toISOString(),
      text: '', toolInputJson: JSON.stringify({ questions: [{ question: 'Pick', options: [{ label: 'One' }, { label: 'Two' }] }] }) }
    try {
      await store.machines.upsertMachine({ id: store.hostMachineId, name: 'Host', hostname: 'test',
        tokenHash: 'test', ownerUserId: firstAdminMemberId(), assignment: { server: true, agentExecution: true } })
      await registry.gateway.attachDaemon(store.hostMachineId, (msg) => {
        frames.push(msg)
        // The synthesis reads the live menu's options from the transcript tail.
        if (msg.type === 'transcriptRead') {
          void registry.gateway.routeDaemonFrame(store.hostMachineId, { type: 'transcriptReadResult',
            requestId: msg.requestId, sessionId: msg.sessionId, items: [askItem], hasMore: false })
        }
      })
      const { sessionId } = await registry.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/project' })
      // No `driverId`: nothing on the daemon owns this session's menus.
      await registry.gateway.routeDaemonFrame(store.hostMachineId, { type: 'bind', sessionId,
        cmd: 'claude', cwd: '/project', agentKind: 'claude-code', geometry: { cols: 80, rows: 24 } })
      expect(registry.modules.sessions.sessions.get(sessionId)?.hasBoundDriver).toBe(false)
      const at = new Date().toISOString()
      await registry.gateway.routeDaemonFrame(store.hostMachineId, { type: 'agentState', sessionId, state: {
        phase: 'needs_user', since: at, stateObservedAt: at, stateSource: 'hook', nativeSubagentCount: 0,
        need: { kind: 'question', summary: 'Pick' } } })
      const opened = async () => {
        for (let i = 0; i < 200; i++) {
          const open = await registry.modules.interactions.listOpen(sessionId)
          if (open.length > 0) return open
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        throw new Error('the state shadow never opened the ask')
      }
      const [row] = await opened()
      expect(row).toMatchObject({ kind: 'question', source: 'hook', answerable: 'keystroke-emulated', status: 'asked' })
      const claims = vi.spyOn(store.interactions, 'answer')
      const principal = userCommandPrincipal(firstAdminMemberId(), 'admin')
      const sent = frames.length
      const refused = { ok: false, reason: 'not-yet-supported',
        detail: 'this session has no bound driver to answer its menu; answer it in the terminal' }
      // The aggregate's own answer path, and its retry.
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await registry.modules.interactions.answer({ id: row!.id, text: 'Two',
          principal: inboxPrincipalFromCommand(principal), answeredBy: 'human' })).toEqual(refused)
      }
      // The web client's command, which reaches the same aggregate.
      expect(await dispatchSessionCommand(await sessionCommandCtx(registry.modules, principal.capability),
        'answerAskUserQuestion', { sessionId, interactionId: row!.id, choices: [{ optionIndices: [2] }] }))
        .toMatchObject({ ok: false, reason: 'not-yet-supported' })
      // Never claimed, still the open ask, and nothing went to the daemon.
      expect(claims).not.toHaveBeenCalled()
      expect(await registry.modules.interactions.listOpen(sessionId)).toMatchObject([{ id: row!.id, status: 'asked' }])
      expect(frames.slice(sent).map((frame) => frame.type)).toEqual([])
    } finally {
      await registry.dispose()
      await store.close()
    }
  })

  /**
   * A SCREEN-READ MENU ON A SESSION WITH NO BOUND DRIVER (POD-6338).
   *
   * The same root cause on the other route: a dialog the CLI drew itself,
   * which the classifier read off the screen, so the ask carries its own
   * options and no transcript card. Its old route (`deliverNativeMenu`, removed)
   * ended in the inbox, which since POD-4279 answers only through this
   * aggregate and only with an interaction id. It used to claim the row and
   * then come back refused, so it must be refused before the claim, like the
   * question route.
   */
  it('refuses a screen-read menu answer on a driverless session before the claim, and types nothing', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const frames: ControlMessage[] = []
    try {
      await store.machines.upsertMachine({ id: store.hostMachineId, name: 'Host', hostname: 'test',
        tokenHash: 'test', ownerUserId: firstAdminMemberId(), assignment: { server: true, agentExecution: true } })
      await registry.gateway.attachDaemon(store.hostMachineId, (msg) => {
        frames.push(msg)
        // The synthesis looks in the transcript tail first; a CLI-drawn dialog is not there.
        if (msg.type === 'transcriptRead') {
          void registry.gateway.routeDaemonFrame(store.hostMachineId, { type: 'transcriptReadResult',
            requestId: msg.requestId, sessionId: msg.sessionId, items: [], hasMore: false })
        }
      })
      const { sessionId } = await registry.modules.sessions.createSession({ agentKind: 'claude-code', cwd: '/project' })
      // No `driverId`: nothing on the daemon owns this session's menus.
      await registry.gateway.routeDaemonFrame(store.hostMachineId, { type: 'bind', sessionId,
        cmd: 'claude', cwd: '/project', agentKind: 'claude-code', geometry: { cols: 80, rows: 24 } })
      expect(registry.modules.sessions.sessions.get(sessionId)?.hasBoundDriver).toBe(false)
      const at = new Date().toISOString()
      // A classifier-read dialog: its options ride on the state, not the transcript.
      await registry.gateway.routeDaemonFrame(store.hostMachineId, { type: 'agentState', sessionId, state: {
        phase: 'needs_user', since: at, stateObservedAt: at, stateSource: 'classifier', nativeSubagentCount: 0,
        need: { kind: 'question', summary: 'Trust this folder?', interview: { questions: [
          { question: 'Trust this folder?', options: [{ label: 'Yes, proceed' }, { label: 'No, exit' }] }] } } } })
      const opened = async () => {
        for (let i = 0; i < 200; i++) {
          const open = await registry.modules.interactions.listOpen(sessionId)
          if (open.length > 0) return open
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        throw new Error('the state shadow never opened the ask')
      }
      const [row] = await opened()
      expect(row).toMatchObject({ kind: 'question', source: 'screen-classifier',
        answerable: 'keystroke-emulated', status: 'asked' })
      const claims = vi.spyOn(store.interactions, 'answer')
      const principal = userCommandPrincipal(firstAdminMemberId(), 'admin')
      const sent = frames.length
      const refused = { ok: false, reason: 'not-yet-supported',
        detail: 'this session has no bound driver to answer its menu; answer it in the terminal' }
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await registry.modules.interactions.answer({ id: row!.id,
          answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
          principal: inboxPrincipalFromCommand(principal), answeredBy: 'human' })).toEqual(refused)
      }
      // The web client's command, which reaches the same aggregate.
      expect(await dispatchSessionCommand(await sessionCommandCtx(registry.modules, principal.capability),
        'answerAskUserQuestion', { sessionId, interactionId: row!.id, choices: [{ optionIndices: [1] }] }))
        .toMatchObject({ ok: false, reason: 'not-yet-supported' })
      // The shared predicate get_task reads says the same thing (POD-6338).
      expect(await registry.modules.interactions.answerRefusal(row!)).toEqual({
        reason: refused.reason, detail: refused.detail })
      // Never claimed, still the open ask, and nothing went to the daemon.
      expect(claims).not.toHaveBeenCalled()
      expect(await registry.modules.interactions.listOpen(sessionId)).toMatchObject([{ id: row!.id, status: 'asked' }])
      expect(frames.slice(sent).map((frame) => frame.type)).toEqual([])
    } finally {
      await registry.dispose()
      await store.close()
    }
  })
})
