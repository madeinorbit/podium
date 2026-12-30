/**
 * POD-4427 — THE SERVER NEVER TYPES AT A HARNESS.
 *
 * Every send, answer and initial prompt for an agent session goes to its
 * machine: a queued row as a `session.deliver` machine command (the
 * `deliveries` dep, POD-8062), an answer through the runtime gateway
 * (`contractAnswer`). A stop is a `session.interrupt` record (POD-8016,
 * `session-interrupt.test.ts`).
 * The legacy delivery machine — typing bytes into the PTY, polling readiness,
 * polling the transcript, retrying with backoff — is deleted, and the inbox holds no PTY input
 * port at all. A plain-terminal shell's row goes the same way (POD-8383): its machine types it,
 * and says whether a menu holds the shell. These tests pin the surviving boundary:
 *
 *   - for a harness session, sendText/answer each reach the machine's path once;
 *   - a shell's send is a queued row and its delivery, settled when its machine typed it, and
 *     reported once when its machine said a menu holds it.
 */

import { actorAgent, asAgentIdentityId, asSessionId, asUserId, type SessionId } from '@podium/model'
import { asDelegationRef } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { ClientConn } from '../../gateway/client-registry'
import { harnessInterrupt } from '../../harness-manifest'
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
  const ensured: SessionId[] = []
  const contractAnswers: unknown[] = []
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
      waitForInput: async () => {},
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
    agentStateOf: async () => undefined,
    deliveries: {
      ensure: async (sessionId: SessionId) => {
        ensured.push(sessionId)
      },
      withdraw: async () => 'waiting' as const,
    },
  }
  const inbox = new SessionInbox(deps)
  return {
    inbox,
    session,
    rows,
    ensured,
    contractAnswers,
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
    // The row's delivery was asked for.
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

    expect(h.contractAnswers).toHaveLength(1)
    expect(h.contractAnswers[0]).toMatchObject({ sessionId: SID, interactionId: 'ixn_menu' })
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

describe('answers go to the gateway', () => {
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

    expect(h.contractAnswers).toHaveLength(1)
    expect(h.contractAnswers[0]).toMatchObject({
      sessionId: SID,
      interactionId: 'ixn_native_menu',
    })
  })
})

describe("a shell's send is a queued row its machine types (POD-8383)", () => {
  it('queues each send in order and asks for its delivery, as an agent send does', async () => {
    const shell = harness({ agentKind: 'shell' })
    for (const text of ['first', 'second']) {
      expect(
        await shell.inbox.sendText({
          writer: messageTestWriter(),
          sessionId: SID,
          text,
          principal: agentPrincipal(),
        }),
      ).toEqual({ ok: true, queued: true })
    }
    await flush()
    expect(shell.rows.map((row) => row.text)).toEqual(['first', 'second'])
    expect(shell.ensured).toContain(SID)
  })

  it("queues a send to a shell a menu holds: whether to type it is its machine's answer", async () => {
    const shell = harness({ agentKind: 'shell', phase: 'needs_user' })
    expect(
      await shell.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'held by a menu',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true, queued: true })
    await flush()
    expect(shell.rows).toEqual([expect.objectContaining({ text: 'held by a menu' })])
    expect(shell.promptFailed).toEqual([])
  })

  it('applies a row its machine typed', async () => {
    const shell = harness({ agentKind: 'shell' })
    await shell.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'shell row',
      sourceMessageId: 'msg_shell_settle',
      principal: agentPrincipal(),
    })
    const [row] = shell.rows
    if (!row) throw new Error('the send queued no row')
    await shell.inbox.shellRowTyped(SID, row)
    expect(shell.applied).toEqual([{ sourceMessageId: 'msg_shell_settle', sessionId: SID }])
  })

  it('reports a row its machine said a menu holds once, and keeps it queued', async () => {
    const shell = harness({ agentKind: 'shell' })
    await shell.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'answer first',
      sourceMessageId: 'msg_shell_held',
      principal: agentPrincipal(),
    })
    const [row] = shell.rows
    if (!row) throw new Error('the send queued no row')
    await shell.inbox.shellRowHeld(SID, row)
    await shell.inbox.shellRowHeld(SID, row)
    expect(shell.promptFailed).toHaveLength(1)
    expect(shell.rows).toHaveLength(1)
    expect(shell.applied).toEqual([])
  })
})
