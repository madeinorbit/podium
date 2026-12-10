/**
 * POD-4427 — THE SERVER NEVER TYPES AT A HARNESS.
 *
 * Every send, interrupt, answer and initial prompt for an agent session goes
 * to its machine: a queued row as a `session.deliver` machine command (the
 * `deliveries` dep, POD-8062), an answer and an interrupt through the runtime
 * gateway (`contractAnswer` / `contractInterrupt`).
 * The legacy delivery machine — typing bytes into the PTY, polling readiness,
 * polling the transcript, retrying with backoff — is deleted. These tests pin
 * the surviving boundary:
 *
 *   - the guard: for a harness session, sendText/answer/interruptTurn never
 *     call `daemon.sendInput`, and each reaches the machine's path once;
 *   - shells keep the raw transport.
 */

import { actorAgent, asAgentIdentityId, asSessionId, asUserId, type SessionId } from '@podium/model'
import { asDelegationRef } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { ClientConn } from '../../gateway/client-registry'
import { harnessDisplayName, harnessInterrupt } from '../../harness-manifest'
import { testClientPrincipal } from '../../test-support/client-principal'
import { messageTestWriter } from '../../test-support/message-writer'
import { type InboxPrincipalReference, type QueuedInboxMessage, SessionInbox } from './inbox'
import type { Session } from './session'

const SID = asSessionId('session-target')
const ALICE = asUserId('user:alice')
const AGENT = asSessionId('session-agent')

const agentPrincipal = (): InboxPrincipalReference => ({
  kind: 'agent',
  principalRef: AGENT,
  delegation: asDelegationRef(AGENT),
  attribution: {
    actor: actorAgent(asAgentIdentityId(AGENT)),
    onBehalfOf: ALICE,
  },
})

function harness(
  options: { status?: string; phase?: string; agentKind?: 'claude-code' | 'shell' } = {},
) {
  const rows: Array<QueuedInboxMessage & { sessionId: SessionId; queuedAt: number }> = []
  const failureReported = new Set<string>()
  const sent: unknown[] = []
  const ensured: SessionId[] = []
  const contractAnswers: unknown[] = []
  const contractInterrupts: SessionId[] = []
  const promptFailed: unknown[] = []
  const rejected: unknown[] = []
  const applied: unknown[] = []
  let draft: string | undefined
  const session = {
    sessionId: SID,
    machineId: 'machine-1',
    archived: false,
    status: options.status ?? 'live',
    agentKind: options.agentKind ?? 'claude-code',
    resume: { kind: 'claude-code', value: 'resume-1' },
    hasBoundDriver: false,
    driverId: undefined,
    transcriptAvailable: false,
    agentState: {
      phase: options.phase ?? 'idle',
      since: '2026-08-15T00:00:00.000Z',
    },
    terminal: {
      controllerId: 'client-1',
      transcriptItems: () => [],
      noteInputAttribution: vi.fn(),
    },
  } as unknown as Session
  const deps = {
    getSession: (id: SessionId) => (id === SID ? session : undefined),
    queue: {
      enqueue: async (row: {
        id: string
        sessionId: SessionId
        text: string
        inputOrigin: QueuedInboxMessage['inputOrigin']
        queuedAt: number
        principal: InboxPrincipalReference
        sourceMessageId: string | null
        delivery: QueuedInboxMessage['delivery']
      }) => {
        if (rows.some((existing) => existing.id === row.id)) return false
        rows.push({ ...row, attempts: 0 })
        return true
      },
      list: async (id: SessionId) => rows.filter((row) => row.sessionId === id),
      count: async (id: SessionId) => rows.filter((row) => row.sessionId === id).length,
      delete: async (id: string) => {
        const index = rows.findIndex((row) => row.id === id)
        if (index >= 0) rows.splice(index, 1)
      },
      // The saved marks (POD-7911): in memory here, one winner per row as in the store.
      claim: async (id: string) => {
        const index = rows.findIndex((row) => row.id === id)
        return index < 0 ? undefined : rows.splice(index, 1)[0]
      },
      markFailureReported: async (id: string) => {
        if (!rows.some((row) => row.id === id) || failureReported.has(id)) return false
        failureReported.add(id)
        return true
      },
    },
    daemon: {
      canSendInput: () => true,
      sendInput: (_machineId: unknown, message: unknown) => sent.push(message),
    },
    authorization: {
      authorizeAtDrain: async () => ({ ok: true }) as const,
      applied: async (input: unknown) => {
        applied.push(input)
      },
      rejected: async (input: unknown) => {
        rejected.push(input)
      },
    },
    attention: {
      stateChanged: vi.fn(),
      answered: vi.fn(),
      promptFailed: async (input: unknown) => {
        promptFailed.push(input)
      },
    },
    now: () => Date.now(),
    transact: async <T>(fn: () => Promise<T>): Promise<T> => await fn(),
    afterCommit: (step: () => void | Promise<void>) => {
      void step()
    },
    persist: vi.fn(async () => {}),
    draft: (target: Session) => ({ ...target }) as never,
    persistDraft: vi.fn(async () => {}),
    broadcast: vi.fn(),
    harnessInterrupt,
    harnessName: harnessDisplayName,
    prepareSend: vi.fn(async () => {}),
    ownerOf: async () => ALICE,
    clearDraftIfText: async ({ text }: { text: string }) => {
      if (draft === text) draft = undefined
    },
    restoreDraftIfEmpty: async ({ text }: { text: string }) => {
      if (!draft) draft = text || undefined
    },
    enqueueWithWake: vi.fn(async () => ({ inserted: true, wake: 'requested' as const })),
    onWakeUnavailable: vi.fn(async () => {}),
    contractAnswer: async (input: unknown) => {
      contractAnswers.push(input)
      return { ok: true }
    },
    deliveries: {
      ensure: async (sessionId: SessionId) => {
        ensured.push(sessionId)
      },
      withdraw: async () => 'waiting' as const,
    },
    contractInterrupt: async (sessionId: SessionId) => {
      contractInterrupts.push(sessionId)
      return { ok: true as const }
    },
  }
  const inbox = new SessionInbox(deps)
  return {
    inbox,
    session,
    rows,
    sent,
    ensured,
    contractAnswers,
    contractInterrupts,
    promptFailed,
    rejected,
    applied,
    getDraft: () => draft,
  }
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })

describe('the server never types at a harness (POD-4427)', () => {
  it('sendText queues a row and asks for its delivery without touching PTY bytes', async () => {
    const h = harness()

    expect(
      await h.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'hello agent',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true, queued: true })

    await flush()
    // The daemon gateway saw ZERO raw input frames...
    expect(h.sent).toEqual([])
    // ...and the row's delivery was asked for.
    expect(h.ensured).toContain(SID)
    expect(h.rows).toEqual([expect.objectContaining({ text: 'hello agent' })])
  })

  it('answerAskUserQuestion answers through the gateway without touching PTY bytes', async () => {
    const h = harness()

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_menu',
        choices: [{ optionIndices: [2] }],
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true })

    expect(h.sent).toEqual([])
    expect(h.contractAnswers).toHaveLength(1)
    expect(h.contractAnswers[0]).toMatchObject({ sessionId: SID, interactionId: 'ixn_menu' })
  })

  it('interruptTurn interrupts through the gateway without touching PTY bytes', async () => {
    const h = harness({ phase: 'working' })

    expect(
      await h.inbox.interruptTurn({
        sessionId: SID,
        principal: agentPrincipal(),
      }),
    ).toEqual({
      ok: true,
      requested: 'protocol',
    })

    expect(h.sent).toEqual([])
    expect(h.contractInterrupts).toEqual([SID])
  })

  it('a controller keystroke still reaches the PTY (the raw transport shells keep)', async () => {
    const h = harness()
    const principal = testClientPrincipal('browser-1')
    const client = { id: 'client-1' } as ClientConn
    const handleInputBytes = vi.fn()
    ;(h.session.terminal as unknown as { handleInputBytes: unknown }).handleInputBytes =
      handleInputBytes

    await h.inbox.handleControllerInput(principal, client, SID, Buffer.from('x').toString('base64'))

    expect(handleInputBytes).toHaveBeenCalledOnce()
    expect(h.ensured).toEqual([])
  })
})

describe('answers go to the gateway; shells keep the raw transport', () => {
  it('(b) a pending native-menu answer goes via gateway.answer, never keystrokes', async () => {
    const h = harness()

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_native_menu',
        choices: [
          { optionIndices: [2, 3], multiSelect: true },
          { freeText: 'custom', otherIndex: 4, previewLayout: true },
        ],
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true })

    expect(h.sent).toEqual([])
    expect(h.contractAnswers).toHaveLength(1)
    expect(h.contractAnswers[0]).toMatchObject({
      sessionId: SID,
      interactionId: 'ixn_native_menu',
    })
  })

  it('shell rows settle onto the raw transport in FIFO order', async () => {
    const shell = harness({ agentKind: 'shell' })

    expect(
      await shell.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'first',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true })
    expect(
      await shell.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'second',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true })

    const texts = shell.sent.map((entry) =>
      Buffer.from((entry as { bytes: Uint8Array }).bytes).toString(),
    )
    expect(texts.filter((text) => text !== '\r')).toHaveLength(2)
    expect(shell.ensured).toEqual([])
    expect(shell.rows).toEqual([])
  })

  it('a shell send is raw transport even while the shell is busy — never queued behind readiness', async () => {
    // The deleted loop queued a computing shell's send and typed it later
    // behind readiness waits. A shell has no harness to be ready: bytes go
    // out, both frames, synchronously — the same as a controller keystroke.
    const shell = harness({ agentKind: 'shell', phase: 'working' })

    expect(
      await shell.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'busy shell',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true })

    expect(shell.sent).toHaveLength(2)
    expect(shell.rows).toEqual([])
  })

  it('a queued shell row settles on send with no transcript wait', async () => {
    // The deleted loop held every shell row for a transcript turn that shells
    // never reliably produce. Bytes onto the watched PTY are the delivery.
    const shell = harness({ agentKind: 'shell' })

    expect(
      await shell.inbox.queueText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'shell row',
        sourceMessageId: 'msg_shell_settle',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true, queued: true })

    expect(shell.sent).toHaveLength(2)
    expect(shell.rows).toEqual([])
    expect(shell.applied).toEqual([{ sourceMessageId: 'msg_shell_settle', sessionId: SID }])
  })
})
